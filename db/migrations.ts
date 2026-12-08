import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type postgres from "postgres";
import { inspectContract, tables } from "./contract";

export class MigrationError extends Error {}
type Migration = { tag: string; when: number; hash: string; sql: string };
type Entry = { hash: string; created_at: string | number };

async function assumeMigrationRole(tx: postgres.TransactionSql, role?: string) {
  if (!role) return;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new MigrationError("Invalid migration role name.");
  // Neon may ignore startup role parameters. Select and verify the owner inside
  // each transaction so DDL cannot silently create administrator-owned objects.
  await tx`SET LOCAL ROLE ${tx(role)}`;
  const rows = await tx`SELECT current_user AS role`;
  if (rows[0].role !== role) throw new MigrationError("Migration owner selection failed.");
}

export async function migrationFiles(): Promise<Migration[]> {
  const root = new URL("../drizzle/", import.meta.url);
  const journal = JSON.parse(await readFile(new URL("meta/_journal.json", root), "utf8"));
  return Promise.all(journal.entries.map(async (e: { tag: string; when: number }) => {
    const sql = await readFile(new URL(`${e.tag}.sql`, root), "utf8");
    return { ...e, sql, hash: createHash("sha256").update(sql).digest("hex") };
  }));
}
async function ledger(tx: postgres.TransactionSql): Promise<Entry[]> {
  const exists = await tx`SELECT to_regclass('drizzle.__drizzle_migrations') AS relation`;
  return exists[0].relation ? tx<Entry[]>`SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at,id` : [];
}
function validateHistory(files: Migration[], entries: Entry[]) {
  if (entries.length > files.length || entries.some((entry, i) => entry.hash !== files[i]?.hash || Number(entry.created_at) !== files[i]?.when)) {
    throw new MigrationError("Migration history differs from the checked-in prefix. Stop and review; no automatic repair is permitted.");
  }
}
async function tableCount(tx: postgres.TransactionSql) {
  const rows = await tx`SELECT count(*)::integer AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY(${tables})`;
  return Number(rows[0].count);
}
export async function migrationStatus(client: postgres.Sql, role?: string) {
  const files = await migrationFiles();
  return client.begin("read only", async tx => {
    await tx.unsafe("SET LOCAL statement_timeout = '10s'");
    await assumeMigrationRole(tx, role);
    const entries = await ledger(tx);
    validateHistory(files, entries);
    const contract = await inspectContract(tx);
    return { applied: entries.length, pending: files.slice(entries.length).map(f => f.tag), schema: contract.schema, issues: contract.issues };
  });
}

export async function runMigrations(client: postgres.Sql, mode: "migrate" | "adopt-existing", role?: string) {
  const files = await migrationFiles();
  return client.begin(async tx => {
    await tx.unsafe("SET LOCAL lock_timeout = '5s'");
    await tx.unsafe("SET LOCAL statement_timeout = '30s'");
    await assumeMigrationRole(tx, role);
    // One lock protects both ordinary migrations and explicit legacy adoption.
    await tx`SELECT pg_advisory_xact_lock(194712, 1)`;
    const entries = await ledger(tx);
    validateHistory(files, entries);
    const count = await tableCount(tx);
    const pending = files.slice(entries.length);
    if (mode === "adopt-existing") {
      // This operation is deliberately limited to the known legacy runtime-initialized schema.
      if (files.length !== 4 || ![0, 1, 4].includes(entries.length)) throw new MigrationError("Unsupported adoption history. Stop for review.");
      const contract = await inspectContract(tx);
      if (contract.schema !== "compatible") throw new MigrationError("Existing schema is not compatible. Adoption refused.");
    } else if (count && pending.some(f => files.indexOf(f) < 4)) {
      throw new MigrationError("Legacy schema already exists but its migration history is incomplete. Use reviewed adoption, not migration replay.");
    } else if (!count && entries.length) {
      throw new MigrationError("Migration history exists without application tables. Stop for recovery review.");
    }
    await tx.unsafe("CREATE SCHEMA IF NOT EXISTS drizzle");
    await tx.unsafe("CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
    if (mode === "adopt-existing" && pending.length) {
      await tx.unsafe("CREATE TABLE IF NOT EXISTS drizzle.argus_schema_adoptions (id SERIAL PRIMARY KEY, adopted_at timestamptz NOT NULL DEFAULT now(), migration_tags text[] NOT NULL, policy text NOT NULL)");
      await tx`INSERT INTO drizzle.argus_schema_adoptions (migration_tags,policy) VALUES (${pending.map(f => f.tag)}, 'Existing schema verified; current application data preserved. Historical backfill not executed or asserted.')`;
    }
    for (const file of pending) {
      if (mode === "migrate") for (const statement of file.sql.split("--> statement-breakpoint")) {
        if (statement.trim()) await tx.unsafe(statement);
      }
      await tx`INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES (${file.hash},${file.when})`;
    }
    const contract = await inspectContract(tx);
    if (contract.schema !== "compatible") throw new MigrationError("Post-migration schema verification failed. Transaction rolled back.");
    return { mode, recorded: pending.map(f => f.tag), schema: contract.schema, applicationDataPreserved: mode === "adopt-existing" };
  });
}
