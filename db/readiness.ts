import postgres from "postgres";
import { inspectContract, type ContractResult } from "./contract";
import { reportFailure, safeErrorCode } from "./diagnostics";

export type DatabaseReadiness = Pick<ContractResult, "schema" | "permissions"> & { connection: "connected" | "unavailable"; ready: boolean };
export class DatabaseNotReadyError extends Error {
  readonly code = "DATABASE_NOT_READY";
  constructor() { super("ARGUS is temporarily unavailable. Please try again shortly or contact the administrator."); }
}

// A separate, short-lived client lets us close an overdue probe without touching sessions
// or cancelling unrelated application queries. No intervals or keep-alive probes.
export async function probeDatabase(url: string | undefined): Promise<DatabaseReadiness> {
  const startedAt = Date.now();
  let connection: DatabaseReadiness["connection"] = "unavailable";
  let client: postgres.Sql | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!url) throw new DatabaseNotReadyError();
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
    client = postgres(url, { max: 1, prepare: false, ssl: local ? false : "require", connect_timeout: 5, idle_timeout: 1, onnotice: () => undefined });
    const sql = client;
    const work = sql.begin("read only", async tx => {
      await tx.unsafe("SET LOCAL statement_timeout = '1500ms'");
      await tx`SELECT 1 AS ok`;
      connection = "connected";
      const result = await inspectContract(tx);
      return { connection, schema: result.schema, permissions: result.permissions, ready: result.schema === "compatible" && result.permissions === "sufficient" };
    });
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void sql.end({ timeout: 0 }).catch(() => undefined);
        reject(Object.assign(new Error("Readiness timeout"), { code: "ETIMEDOUT" }));
      }, 10_000);
    });
    const result = await Promise.race([work, deadline]);
    if (!result.ready) reportFailure("readiness", undefined, result.permissions === "insufficient" ? "permissions" : "schema", Date.now() - startedAt);
    return result;
  } catch (error) {
    reportFailure("readiness", error, "exception", Date.now() - startedAt);
    return { connection, schema: "unknown", permissions: safeErrorCode(error) === "42501" ? "insufficient" : "unknown", ready: false };
  } finally {
    if (timer) clearTimeout(timer);
    await client?.end({ timeout: 0 }).catch(() => undefined);
  }
}

export function createReadinessGuard(probe: () => Promise<DatabaseReadiness>, now = Date.now) {
  let validUntil = 0;
  let pending: Promise<void> | undefined;
  return async function assertReady() {
    if (now() < validUntil) return;
    if (!pending) pending = probe().then(result => {
      if (!result.ready) throw new DatabaseNotReadyError();
      validUntil = now() + 30_000;
    }).finally(() => { pending = undefined; });
    await pending;
  };
}
