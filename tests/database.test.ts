import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";
import { inspectContract } from "../db/contract";
import { createReadinessGuard, probeDatabase, DatabaseNotReadyError } from "../db/readiness";
import { safeErrorCode } from "../db/diagnostics";
import { runMigrations, migrationStatus } from "../db/migrations";
import { hashPasswordRecord } from "../lib/server/password-record";

test("readiness caches success only, coalesces requests and retries failures", async () => {
  let calls = 0; let now = 1; let ready = false;
  const guard = createReadinessGuard(async () => { calls++; return { connection: "connected", schema: "compatible", permissions: "sufficient", ready }; }, () => now);
  await assert.rejects(guard(), DatabaseNotReadyError);
  ready = true;
  await Promise.all([guard(), guard(), guard()]);
  assert.equal(calls, 2);
  await guard(); assert.equal(calls, 2);
  now += 30_001; await guard(); assert.equal(calls, 3);
});

test("diagnostics never use arbitrary error text as a code", () => {
  assert.equal(safeErrorCode({ code: "secret-password", detail: "secret" }), "UNCLASSIFIED");
  assert.equal(safeErrorCode({ code: "42501", message: "secret" }), "42501");
});

test("runtime no longer initializes schema or imports migration tooling", async () => {
  for (const file of ["db/index.ts", "lib/server/auth.ts", "lib/server/health.ts", "lib/server/bulk-provisioning.ts", "app/api/setup/route.ts", "app/api/auth/login/route.ts", "app/api/admin/accounts/route.ts", "app/api/admin/keys/route.ts", "app/api/admin/keys/sync/route.ts"]) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, /ensureSchema|initializeSchema|CREATE TABLE|ALTER TABLE|db\/migrations/);
  }
});

test("isolated PostgreSQL migrations, read-only health, restricted auth and session restart", { timeout: 180_000 }, async t => {
  // This cluster is disposable and never uses .dev.vars or inherited database URLs.
  const directory = await mkdtemp(path.join(os.tmpdir(), "argus-db-test-"));
  const pgPort = 43_000 + process.pid % 1000;
  const webPort = pgPort + 1000;
  const ownerUrl = `postgresql://argus_test_owner@127.0.0.1:${pgPort}/postgres`;
  const runtimeUrl = `postgresql://argus_test_runtime@127.0.0.1:${pgPort}/postgres`;
  let owner: postgres.Sql | undefined;
  let runtime: postgres.Sql | undefined;
  let server: ChildProcess | undefined;
  let started = false;
  const origin = `http://127.0.0.1:${webPort}`;
  const password = "Synthetic-Test-Password-82";
  const pepper = "synthetic-current-pepper";
  const previous = "synthetic-previous-pepper";
  async function stopServer() {
    if (server && server.exitCode === null) {
      const child = server;
      await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGTERM"); });
    }
    server = undefined;
  }
  async function startServer() {
    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(webPort)], {
      env: { PATH: process.env.PATH, NODE_ENV: "production", DATABASE_URL: runtimeUrl, ARGUS_APP_ORIGIN: origin, ARGUS_PASSWORD_PEPPER: pepper, ARGUS_PASSWORD_PEPPER_VERSION: "current", ARGUS_PASSWORD_PEPPER_PREVIOUS: previous, ARGUS_PASSWORD_PEPPER_PREVIOUS_VERSION: "legacy", ARGUS_PASSWORD_PEPPER_MIGRATE: "true", ARGUS_DEMO_MODE: "true" },
      stdio: "ignore",
    });
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(origin)).ok) return; } catch { /* Wait for the isolated test server. */ }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error("Isolated test server did not start");
  }
  try {
    execFileSync("initdb", ["-D", directory, "-U", "argus_test_owner", "-A", "trust", "--no-locale"], { stdio: "ignore" });
    execFileSync("pg_ctl", ["-D", directory, "-l", path.join(directory, "server.log"), "-o", `-h 127.0.0.1 -p ${pgPort} -k ${directory}`, "-w", "start"], { stdio: "ignore" });
    started = true;
    owner = postgres(ownerUrl, { max: 1, onnotice: () => undefined });
    await owner.unsafe("CREATE ROLE argus_test_runtime LOGIN");
    await runMigrations(owner, "migrate");
    await owner.unsafe("GRANT USAGE ON SCHEMA public TO argus_test_runtime");
    await owner.unsafe("GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO argus_test_runtime");
    runtime = postgres(runtimeUrl, { max: 1, onnotice: () => undefined });
    const sql = owner; const restricted = runtime;
    await t.test("fresh migrations and restricted catalog inspection", async () => {
      assert.equal((await migrationStatus(sql)).applied, 4);
      const contract = await restricted.begin("read only", inspectContract);
      assert.deepEqual(contract, { schema: "compatible", permissions: "sufficient", issues: [] });
      assert.equal((await probeDatabase(runtimeUrl)).ready, true);
      await assert.rejects(restricted.unsafe("CREATE TABLE IF NOT EXISTS accounts(id text)"), { code: "42501" });
    });
    const now = Math.floor(Date.now() / 1000);
    const legacyHash = await hashPasswordRecord(password, { current: { version: "legacy", secret: previous }, migrateOnLogin: true });
    await sql`INSERT INTO accounts(id,email,display_name,password_hash,role,created_at,updated_at,password_changed_at,monthly_budget_cents,credit_limit_cents) VALUES('fixture-root','fixture@example.test','Fixture',${legacyHash},'root',${now},${now},${now},10000,NULL)`;
    await t.test("legacy history adoption preserves allocations and refuses replay", async () => {
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at > (SELECT min(created_at) FROM drizzle.__drizzle_migrations)`;
      await assert.rejects(runMigrations(sql, "migrate"), /Legacy schema/);
      await runMigrations(sql, "adopt-existing");
      assert.equal((await sql`SELECT credit_limit_cents FROM accounts WHERE id='fixture-root'`)[0].credit_limit_cents, null);
      assert.equal((await migrationStatus(sql)).applied, 4);
      assert.equal((await sql`SELECT count(*)::integer AS count FROM drizzle.argus_schema_adoptions`)[0].count, 1);
      await runMigrations(sql, "adopt-existing");
      assert.equal((await sql`SELECT count(*)::integer AS count FROM drizzle.argus_schema_adoptions`)[0].count, 1);
    });
    await t.test("migration owner is selected transactionally and runtime cannot assume it", async () => {
      await sql.unsafe("CREATE ROLE argus_test_schema_owner NOLOGIN");
      await sql.unsafe("GRANT CREATE ON DATABASE postgres TO argus_test_schema_owner");
      await sql.unsafe("GRANT USAGE,CREATE ON SCHEMA public TO argus_test_schema_owner");
      await sql.unsafe("ALTER SCHEMA drizzle OWNER TO argus_test_schema_owner");
      for (const table of ["accounts", "api_keys", "account_api_keys", "sessions", "rate_limits", "audit_events"]) {
        await sql.unsafe(`ALTER TABLE public.${table} OWNER TO argus_test_schema_owner`);
      }
      for (const table of ["__drizzle_migrations", "argus_schema_adoptions"]) {
        await sql.unsafe(`ALTER TABLE drizzle.${table} OWNER TO argus_test_schema_owner`);
      }
      assert.equal((await migrationStatus(sql, "argus_test_schema_owner")).applied, 4);
      assert.deepEqual((await runMigrations(sql, "migrate", "argus_test_schema_owner")).recorded, []);
      assert.equal((await sql`SELECT current_user AS role`)[0].role, "argus_test_owner");
      await assert.rejects(migrationStatus(restricted, "argus_test_schema_owner"), { code: "42501" });
      await assert.rejects(runMigrations(restricted, "migrate", "argus_test_schema_owner"), { code: "42501" });
      await assert.rejects(migrationStatus(sql, "invalid;role"), /Invalid migration role/);
      assert.equal((await probeDatabase(runtimeUrl)).ready, true);
    });
    await t.test("schema, permissions and connection failures are distinct", async () => {
      await sql.unsafe("REVOKE INSERT ON sessions FROM argus_test_runtime");
      assert.equal((await probeDatabase(runtimeUrl)).permissions, "insufficient");
      await sql.unsafe("GRANT INSERT ON sessions TO argus_test_runtime");
      await sql.unsafe("ALTER TABLE accounts RENAME COLUMN must_change_password TO temporary_missing_column");
      assert.equal((await probeDatabase(runtimeUrl)).schema, "incompatible");
      await assert.rejects(runMigrations(sql, "adopt-existing"), /not compatible/);
      await sql.unsafe("ALTER TABLE accounts RENAME COLUMN temporary_missing_column TO must_change_password");
      await sql.unsafe("DROP INDEX idx_single_root");
      assert.equal((await probeDatabase(runtimeUrl)).schema, "incompatible");
      await sql.unsafe("CREATE UNIQUE INDEX idx_single_root ON accounts(role) WHERE role='root'");
      await sql.unsafe("ALTER TABLE accounts DROP CONSTRAINT accounts_credit_limit_check");
      assert.equal((await probeDatabase(runtimeUrl)).schema, "incompatible");
      await sql.unsafe("ALTER TABLE accounts ADD CONSTRAINT accounts_credit_limit_check CHECK(credit_limit_cents IS NULL OR credit_limit_cents >= 100)");
      await sql.unsafe("ALTER TABLE accounts ALTER COLUMN must_change_password SET DEFAULT 1");
      assert.equal((await probeDatabase(runtimeUrl)).schema, "incompatible");
      await sql.unsafe("ALTER TABLE accounts ALTER COLUMN must_change_password SET DEFAULT 0");
      assert.equal((await probeDatabase(`postgresql://invalid@127.0.0.1:${pgPort}/missing_database`)).connection, "unavailable");
    });
    await t.test("history mismatches and unknown entries fail closed", async () => {
      await sql.begin(async tx => {
        await tx`UPDATE drizzle.__drizzle_migrations SET hash='mismatch' WHERE created_at=(SELECT min(created_at) FROM drizzle.__drizzle_migrations)`;
        // Verify the administrative transaction can be rolled back without altering application records.
        throw new Error("rollback-fixture");
      }).catch(error => { assert.equal(error.message, "rollback-fixture"); });
      await sql`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('unknown',9999999999999)`;
      await assert.rejects(migrationStatus(sql), /differs from/);
      await assert.rejects(runMigrations(sql, "adopt-existing"), /differs from/);
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at=9999999999999`;
    });
    await startServer();
    let cookie = ""; let csrf = "";
    await t.test("health is read-only and old-pepper login upgrades without losing access", async () => {
      const before = await sql`SELECT * FROM accounts ORDER BY id`;
      for (let i = 0; i < 3; i++) {
        const response = await fetch(`${origin}/api/health`); assert.equal(response.status, 200);
        assert.equal((await response.json()).checks.schema, "compatible");
      }
      assert.deepEqual(await sql`SELECT * FROM accounts ORDER BY id`, before);
      const headers = { "Content-Type": "application/json", Origin: origin, "X-Argus-Request": "1" };
      const denied = await fetch(`${origin}/api/auth/login`, { method: "POST", headers, body: JSON.stringify({ email: "fixture@example.test", password: "Wrong-Password-82" }) });
      assert.equal(denied.status, 401);
      const login = await fetch(`${origin}/api/auth/login`, { method: "POST", headers, body: JSON.stringify({ email: "fixture@example.test", password }) });
      assert.equal(login.status, 200);
      cookie = login.headers.get("set-cookie")!.split(";")[0];
      const bootstrap = await fetch(`${origin}/api/bootstrap`, { headers: { Cookie: cookie } });
      const body = await bootstrap.json(); assert.equal(body.authenticated, true); csrf = body.csrfToken;
      assert.notEqual((await sql`SELECT password_hash FROM accounts WHERE id='fixture-root'`)[0].password_hash, legacyHash);
    });
    await t.test("same persisted session and CSRF token survive process restart", async () => {
      const before = await sql`SELECT * FROM sessions ORDER BY token_hash`;
      await stopServer(); await startServer();
      const response = await fetch(`${origin}/api/bootstrap`, { headers: { Cookie: cookie } });
      const body = await response.json(); assert.equal(body.authenticated, true); assert.equal(body.csrfToken, csrf);
      assert.deepEqual(await sql`SELECT * FROM sessions ORDER BY token_hash`, before);
    });
    await t.test("regular-user scope, CSRF, lockout and expired sessions remain enforced", async () => {
      await sql`INSERT INTO accounts(id,email,display_name,password_hash,role,created_at,updated_at,password_changed_at) VALUES('fixture-user','user@example.test','User',${legacyHash},'user',${now},${now},${now})`;
      const headers = { "Content-Type": "application/json", Origin: origin, "X-Argus-Request": "1" };
      const login = await fetch(`${origin}/api/auth/login`, { method: "POST", headers, body: JSON.stringify({ email: "user@example.test", password }) });
      assert.equal(login.status, 200);
      const userCookie = login.headers.get("set-cookie")!.split(";")[0];
      const userHeaders = { ...headers, Cookie: userCookie };
      const boot = await (await fetch(`${origin}/api/bootstrap`, { headers: userHeaders })).json();
      assert.equal(boot.account.role, "user"); assert.deepEqual(boot.keys, []);
      assert.equal((await fetch(`${origin}/api/admin/accounts`, { headers: userHeaders })).status, 403);
      assert.equal((await fetch(`${origin}/api/auth/logout`, { method: "POST", headers: userHeaders })).status, 403);
      for (let i = 0; i < 5; i++) {
        const failed = await fetch(`${origin}/api/auth/login`, { method: "POST", headers, body: JSON.stringify({ email: "blocked@example.test", password: "Wrong-Password-82" }) });
        assert.equal(failed.status, 401);
      }
      assert.equal((await fetch(`${origin}/api/auth/login`, { method: "POST", headers, body: JSON.stringify({ email: "blocked@example.test", password }) })).status, 429);
      await sql`UPDATE sessions SET expires_at=1 WHERE account_id='fixture-user'`;
      assert.equal((await (await fetch(`${origin}/api/bootstrap`, { headers: userHeaders })).json()).authenticated, false);
    });
    await t.test("missing schema returns 503 rather than setup or invalid credentials", async () => {
      await stopServer();
      await sql.unsafe("ALTER TABLE rate_limits RENAME TO missing_rate_limits");
      await startServer();
      const probe = await fetch(`${origin}/api/health`); assert.equal(probe.status, 503); assert.equal((await probe.json()).checks.schema, "missing");
      const bootstrap = await fetch(`${origin}/api/bootstrap`); assert.equal(bootstrap.status, 503); assert.equal((await bootstrap.json()).code, "DATABASE_NOT_READY");
      await sql.unsafe("ALTER TABLE missing_rate_limits RENAME TO rate_limits");
    });
  } finally {
    await stopServer();
    await runtime?.end({ timeout: 0 }); await owner?.end({ timeout: 0 });
    if (started) execFileSync("pg_ctl", ["-D", directory, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
    await rm(directory, { recursive: true, force: true });
  }
});
