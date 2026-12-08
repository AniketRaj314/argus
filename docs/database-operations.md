# Database operations

## Runtime boundary

The web app and local MCP never initialize or migrate schema. Every shared database operation passes a read-only readiness guard. Successful guards are cached for 30 seconds per process; failures are not cached. Health checks always make a fresh probe. Probes use explicit read-only transactions, 1.5-second statement deadlines, a 5-second connection timeout and a 10-second overall deadline that closes only the probe connection. They read PostgreSQL catalogs, never application rows.

`/api/health` returns 200 only for a connected database, compatible schema and sufficient runtime permissions. Otherwise it returns 503 with separate connection/schema/permission states. Unknown means the check could not complete, not that the schema is absent. `/health` displays the same result. OpenAI provider configuration is not an upstream availability check.

Readiness does not depend on migration-history access. This permits safe operation of an already compatible legacy database before its history is explicitly reconciled. Missing schema never means first-run setup is allowed.

## Credentials

- `DATABASE_URL`: restricted runtime login, usually pooled. Used by web, local development and MCP.
- `DATABASE_URL_UNPOOLED`: an optional direct URL for the same restricted login. Not automatically used by migration tools and not evidence of elevated authority.
- `ARGUS_MIGRATION_DATABASE_URL`: direct, TLS-protected connection using a separately authorized migration login. Supply only to the operator process or a dedicated CI migration job. Do not put it in Railway web variables, local `.dev.vars`, browser variables or MCP configuration. Commands fail closed if absent. Neon `-pooler` endpoints are rejected for migrations.
- `ARGUS_MIGRATION_ROLE`: required owner role for operator commands. Production uses `argus_schema_owner` (NOLOGIN). The separately authenticated operator must be allowed to SET ROLE to it. Every migration/status transaction explicitly selects and verifies this role; do not rely on connection URL role parameters, which Neon may ignore. Do not configure this in the web or MCP environment.

Use a secret manager or an owner-only temporary file and an in-memory launcher to supply migration credentials. Do not put URLs in command arguments, shell history or logs. Delete temporary secret files after use. Scripts print only migration names, counts, schema issue identifiers and allowlisted error categories/codes.

## Commands

```sh
npm run db:check
npm run db:status
npm run db:migrate
```

`db:check` loads the existing local runtime configuration and only checks readiness. `db:status` requires the migration credential and reads catalog/history metadata. `db:migrate` requires the migration credential, verifies the exact journal/checksum prefix, takes a transaction-scoped advisory lock and applies pending reviewed SQL in a transaction. Lock waits are limited to 5 seconds; individual migration statements to 30 seconds. A failure rolls back this run. Never modify an already recorded migration file.

There is no automatic build/start/deploy migration command. Run migrations as a separate release step before deploying code that requires a new schema. Destructive changes require a separate approved plan. Backfills must be explicit, reviewed, tracked operations, never request-time repairs. Large backfills need a dedicated resumable design rather than increasing startup deadlines.

## Existing runtime-initialized production

The December 2026 investigation found a compatible schema but only migration `0000` recorded. Do not run the pending SQL blindly: `0002` copies legacy monthly credits into empty total allocations, while `0003` would add an existing column.

1. Confirm the exact Neon project, branch and database; establish a recovery point and stop concurrent schema changes. Never use a copied production branch for credential experiments without tracking its access.
2. With the authorized migration login, run `db:status`. Stop on checksum/history mismatch or incompatible schema.
3. Explicitly adopt the existing schema:

   ```sh
   npm run db:adopt-existing -- --preserve-existing-data
   ```

   This command is deliberately limited to the four known legacy migrations. It verifies the full contract, records missing migration hashes, and writes a separate `drizzle.argus_schema_adoptions` metadata record stating that current application data was preserved and the historical backfill was **not** executed or asserted. It does not read or update application records. A second invocation is a no-op for adoption history. Any unresolved legacy credit conversion needs separate review and authorization.
4. Run `db:status` again, then `db:check` as the runtime role.
5. Deploy the no-runtime-DDL release and verify existing login/session behavior. Keep every pepper/version, session cookie setting and runtime credential unchanged.

If the migration credential or recovery point is unavailable, the compatible runtime fix can be deployed independently. Report adoption/ownership cleanup as incomplete, not silently completed. Do not revert to the old request-time initializer as a rollback strategy.

## Least privilege and ownership

Use a dedicated non-login owner role for the application tables and migration schema. The migration login may assume that owner role. The runtime login must not own objects or be a member of that owner role, and must not have schema CREATE, role-management, database-management, superuser or RLS-bypass privileges.

The runtime needs CONNECT to this database, USAGE on public, SELECT/INSERT/UPDATE/DELETE on accounts, api_keys, account_api_keys, sessions and rate_limits, and SELECT/INSERT on audit_events. IDs are application-generated text, so runtime does not need sequence access. It does not need access to the drizzle schema. Grant exact privileges on future tables explicitly.

For an existing runtime owner, use an authorized Neon administrative session to transfer ownership and reapply the required runtime DML grants afterward in the same short transaction. ALTER OWNER rewrites owner ACLs, so grants made only before the transfer are not sufficient. Verify the runtime contract under SET LOCAL ROLE before committing, then from an independent runtime connection. Use explicit object names and a lock timeout; do not use broad `REASSIGN OWNED`, change the database owner, alter unrelated tables, change runtime passwords, revoke sessions or touch other services. If the administrator cannot safely assume the necessary owner roles, stop instead of temporarily broadening runtime privileges.

Production ownership was isolated on December 8, 2026. `argus_schema_owner` owns the six application tables and the drizzle metadata schema/tables/sequences. The existing `neondb_owner` operator can assume this role, while `argus_20261024` cannot. The owner has public schema CREATE and database CREATE for explicit migration-schema management; runtime has neither. Operator access remains outside Railway and MCP. Supply the direct operator URL securely plus `ARGUS_MIGRATION_ROLE=argus_schema_owner`, then run `db:status` before any future reviewed migration. No new login or password was created for this change.

## Fresh installation

1. Create the database, owner/migration roles and restricted runtime login through your database administrator.
2. Supply the separate direct migration URL and run `db:migrate`. On a truly fresh database all four historical migrations run; the historical backfill has no existing accounts to modify.
3. Grant the runtime privileges above and run `db:check` using the runtime URL.
4. Start ARGUS, complete root setup, then remove the setup token. Root setup only inserts application data, never schema.

An incomplete schema with an incomplete ledger is not a fresh installation. Migration tooling refuses it rather than guessing which DDL or backfill already ran.

## Validation and Serverless

`npm test` builds the production app and creates a disposable local PostgreSQL cluster using `initdb` and `pg_ctl` on PATH (PostgreSQL 16+). It never loads `.dev.vars` for database integration tests. The fixture includes a non-owner runtime, legacy migration history, synthetic old-pepper credentials and persisted sessions. Tests cover read-only health, denied CREATE, migration adoption, schema/access failures, login upgrades and session/CSRF survival across process restarts. Existing password, CSRF, rate-limit and browser-secret tests also run.

Keep Railway Serverless enabled. Do not add periodic database probes, scheduled application pings or telemetry to compensate for cold starts. Pools retain the existing idle timeout. For live verification, stop dashboard polling, observe Sleeping through Railway, then make one request without retries and check its status/latency. Test database readiness and a previously authenticated session, not only the HTML shell. Observe Sleeping again afterward. A short deployment or cold-start delay is expected; a new login requirement is not.

Production verification uses an existing user only with authorization, never test-account creation or key sync. Do not log cookies, CSRF tokens, credentials, password hashes or returned account records.
