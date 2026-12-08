import postgres from "postgres";
import { probeDatabase } from "../db/readiness";
import { migrationStatus, runMigrations, MigrationError } from "../db/migrations";
import { reportFailure } from "../db/diagnostics";

const command = process.argv[2];
let client: postgres.Sql | undefined;
try {
  if (command === "check") {
    const result = await probeDatabase(process.env.DATABASE_URL);
    console.log(JSON.stringify(result));
    if (!result.ready) process.exitCode = 1;
  } else {
    if (!["status", "migrate", "adopt-existing"].includes(command)) throw new MigrationError("Expected check, status, migrate, or adopt-existing.");
    const url = process.env.ARGUS_MIGRATION_DATABASE_URL;
    if (!url) throw new MigrationError("ARGUS_MIGRATION_DATABASE_URL is required. Runtime credentials are never used as a fallback.");
    const role = process.env.ARGUS_MIGRATION_ROLE;
    if (!role) throw new MigrationError("ARGUS_MIGRATION_ROLE is required. Select the authorized non-login schema owner explicitly.");
    const host = new URL(url).hostname;
    if (host.includes("-pooler")) throw new MigrationError("Use a direct migration connection, not the Neon pooler.");
    if (command === "adopt-existing" && !process.argv.includes("--preserve-existing-data")) throw new MigrationError("Adoption requires --preserve-existing-data after schema/history review and a recovery point.");
    client = postgres(url, { max: 1, prepare: false, connect_timeout: 10, ssl: ["localhost", "127.0.0.1", "[::1]"].includes(host) ? false : "require", onnotice: () => undefined });
    console.log(JSON.stringify(command === "status" ? await migrationStatus(client, role) : await runMigrations(client, command as "migrate" | "adopt-existing", role)));
  }
} catch (error) {
  if (error instanceof MigrationError) console.error(error.message);
  else reportFailure("migration", error);
  process.exitCode = 1;
} finally {
  await client?.end({ timeout: 2 });
}
