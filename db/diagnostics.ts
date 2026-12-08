import { randomUUID } from "node:crypto";

// Never pass database exceptions to a logger. Driver errors can contain bind values.
const codes = new Set(["42501", "42P01", "42703", "28P01", "28000", "3D000", "3F000", "57014", "57P01", "08000", "08001", "08003", "08006", "53300", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "CONNECT_TIMEOUT", "CONNECTION_CLOSED"]);

export function safeErrorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && codes.has(code) ? code : "UNCLASSIFIED";
}

const lastReported = new Map<string, number>();

export function reportFailure(operation: "readiness" | "request" | "mcp" | "migration", error: unknown, category: "exception" | "schema" | "permissions" = "exception", elapsedMs?: number) {
  const code = safeErrorCode(error);
  const key = `${operation}:${category}:${code}`;
  const now = Date.now();
  if (now - (lastReported.get(key) ?? 0) < 30_000) return;
  lastReported.set(key, now);
  const revision = process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "";
  console.error(JSON.stringify({ event: "argus_failure", operation, category, code,
    diagnosticId: randomUUID(), revision: /^[a-f0-9]{40}$/i.test(revision) ? revision.slice(0, 8) : null,
    ...(Number.isFinite(elapsedMs) ? { elapsedMs: Math.max(0, Math.round(elapsedMs!)) } : {}),
  }));
}
