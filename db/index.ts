import "server-only";
import postgres from "postgres";
import { createReadinessGuard, probeDatabase, DatabaseNotReadyError } from "./readiness";
import { reportFailure, safeErrorCode } from "./diagnostics";

type RuntimeEnv = {
  DATABASE_URL?: string;
  OPENAI_ADMIN_KEY?: string;
  ARGUS_APP_ORIGIN?: string;
  ARGUS_SETUP_TOKEN?: string;
  ARGUS_PASSWORD_PEPPER?: string;
  ARGUS_PASSWORD_PEPPER_VERSION?: string;
  ARGUS_PASSWORD_PEPPER_PREVIOUS?: string;
  ARGUS_PASSWORD_PEPPER_PREVIOUS_VERSION?: string;
  ARGUS_PASSWORD_PEPPER_MIGRATE?: string;
  ARGUS_DEMO_MODE?: string;
};

type QueryExecutor = postgres.Sql | postgres.TransactionSql;

export function getRuntimeEnv(): RuntimeEnv {
  return {
    DATABASE_URL: process.env.DATABASE_URL,
    OPENAI_ADMIN_KEY: process.env.OPENAI_ADMIN_KEY,
    ARGUS_APP_ORIGIN: process.env.ARGUS_APP_ORIGIN,
    ARGUS_SETUP_TOKEN: process.env.ARGUS_SETUP_TOKEN,
    ARGUS_PASSWORD_PEPPER: process.env.ARGUS_PASSWORD_PEPPER,
    ARGUS_PASSWORD_PEPPER_VERSION: process.env.ARGUS_PASSWORD_PEPPER_VERSION,
    ARGUS_PASSWORD_PEPPER_PREVIOUS: process.env.ARGUS_PASSWORD_PEPPER_PREVIOUS,
    ARGUS_PASSWORD_PEPPER_PREVIOUS_VERSION: process.env.ARGUS_PASSWORD_PEPPER_PREVIOUS_VERSION,
    ARGUS_PASSWORD_PEPPER_MIGRATE: process.env.ARGUS_PASSWORD_PEPPER_MIGRATE,
    ARGUS_DEMO_MODE: process.env.ARGUS_DEMO_MODE,
  };
}

function databaseUrl(): string {
  const configured = process.env.DATABASE_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV !== "production") return "postgresql://localhost:5432/argus";
  throw new Error("DATABASE_URL is required in production.");
}

function createClient(): postgres.Sql {
  const url = databaseUrl();
  const hostname = new URL(url).hostname;
  const local = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  return postgres(url, {
    max: Number(process.env.ARGUS_DB_POOL_MAX ?? (process.env.VERCEL ? 1 : 5)),
    idle_timeout: 20,
    connect_timeout: 15,
    prepare: false,
    ssl: local ? false : "require",
    onnotice: () => undefined,
  });
}

const globalDatabase = globalThis as typeof globalThis & { __argusPostgres?: postgres.Sql };

function getClient(): postgres.Sql {
  if (!globalDatabase.__argusPostgres) globalDatabase.__argusPostgres = createClient();
  return globalDatabase.__argusPostgres;
}

function numberedParameters(query: string): string {
  let parameter = 0;
  return query.replace(/\?/g, () => `$${++parameter}`);
}

class PreparedStatement {
  private values: unknown[] = [];

  constructor(private readonly query: string) {}

  bind(...values: unknown[]): PreparedStatement {
    this.values = values;
    return this;
  }

  private async execute(executor?: QueryExecutor) {
    await assertDatabaseReady();
    try {
      return await (executor ?? getClient()).unsafe(numberedParameters(this.query), this.values as never[]);
    } catch (error) {
      if (safeErrorCode(error) !== "UNCLASSIFIED") {
        reportFailure("request", error);
        throw new DatabaseNotReadyError();
      }
      throw error;
    }
  }

  async first<T>(): Promise<T | null> {
    const rows = await this.execute();
    return (rows[0] as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    const rows = await this.execute();
    return { results: Array.from(rows) as T[] };
  }

  async run(executor?: QueryExecutor): Promise<{ success: true; meta: { changes: number } }> {
    const rows = await this.execute(executor);
    return { success: true, meta: { changes: rows.count ?? rows.length } };
  }
}

class ArgusDatabase {
  prepare(query: string): PreparedStatement {
    return new PreparedStatement(query);
  }

  async batch(statements: PreparedStatement[]) {
    await assertDatabaseReady();
    try {
      return await getClient().begin(async (transaction) => {
        const results = [];
        for (const statement of statements) results.push(await statement.run(transaction));
        return results;
      });
    } catch (error) {
      if (safeErrorCode(error) !== "UNCLASSIFIED") {
        reportFailure("request", error);
        throw new DatabaseNotReadyError();
      }
      throw error;
    }
  }
}

const database = new ArgusDatabase();

export function getDb(): ArgusDatabase {
  return database;
}

export const assertDatabaseReady = createReadinessGuard(() => probeDatabase(
  process.env.DATABASE_URL?.trim() || (process.env.NODE_ENV !== "production" ? "postgresql://localhost:5432/argus" : undefined),
));

export type AccountRow = {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: "root" | "user";
  status: "active" | "disabled";
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
  must_change_password: number;
  credit_limit_cents: number | null;
};
