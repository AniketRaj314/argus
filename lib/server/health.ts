import "server-only";
import packageJson from "../../package.json";
import { getRuntimeEnv } from "../../db";
import { probeDatabase, type DatabaseReadiness } from "../../db/readiness";

export const ARGUS_VERSION = packageJson.version;

export type HealthSnapshot = {
  status: "operational" | "degraded";
  version: string;
  checkedAt: string;
  responseTimeMs: number;
  environment: "production" | "development" | "test";
  deployment: "railway" | "vercel" | "standalone";
  revision: string | null;
  checks: {
    application: "operational";
    database: "connected" | "unavailable";
    schema: DatabaseReadiness["schema"];
    permissions: DatabaseReadiness["permissions"];
    usageSource: "openai" | "demo" | "not-configured";
  };
};

export async function getHealthSnapshot(): Promise<HealthSnapshot> {
  const startedAt = Date.now();
  const env = getRuntimeEnv();
  const readiness = await probeDatabase(env.DATABASE_URL);
  const usageSource = env.ARGUS_DEMO_MODE === "true"
    ? "demo"
    : env.OPENAI_ADMIN_KEY ? "openai" : "not-configured";
  const environment = process.env.NODE_ENV === "production"
    ? "production" : process.env.NODE_ENV === "test" ? "test" : "development";
  const deployment = process.env.RAILWAY_ENVIRONMENT
    ? "railway" : process.env.VERCEL ? "vercel" : "standalone";
  const revision = (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "").slice(0, 8) || null;

  return {
    status: readiness.ready ? "operational" : "degraded",
    version: ARGUS_VERSION,
    checkedAt: new Date().toISOString(),
    responseTimeMs: Date.now() - startedAt,
    environment,
    deployment,
    revision,
    checks: { application: "operational", database: readiness.connection, schema: readiness.schema, permissions: readiness.permissions, usageSource },
  };
}
