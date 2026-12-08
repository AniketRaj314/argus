import type postgres from "postgres";

// This is a compatibility contract, not a schema initializer. All queries read catalogs.
export const columns = {
  accounts: { text: "id email display_name password_hash role status", integer: "created_at updated_at password_changed_at must_change_password", optionalInteger: "last_login_at monthly_budget_cents credit_limit_cents deleted_at" },
  api_keys: { text: "id key_id label status created_by", integer: "created_at updated_at", optionalText: "project_id" },
  account_api_keys: { text: "account_id api_key_id assigned_by", integer: "assigned_at" },
  sessions: { text: "token_hash account_id csrf_hash", integer: "expires_at created_at last_seen_at", optionalText: "ip_hash user_agent" },
  rate_limits: { text: "key", integer: "attempts window_started_at", optionalInteger: "blocked_until" },
  audit_events: { text: "id action target_type metadata_json", integer: "created_at", optionalText: "actor_account_id target_id ip_hash" },
} as const;
export const tables = Object.keys(columns);
export type SchemaState = "compatible" | "missing" | "incompatible" | "unknown";
export type AccessState = "sufficient" | "insufficient" | "unknown";
export type ContractResult = { schema: SchemaState; permissions: AccessState; issues: string[] };

const normalize = (value: string) => value.replace(/public\.|::text|[\s"()]/g, "");
const checks: Record<string, string[]> = {
  accounts: ["role=ANYARRAY['root','user']", "status=ANYARRAY['active','disabled']", "monthly_budget_centsISNULLORmonthly_budget_cents>=100", "credit_limit_centsISNULLORcredit_limit_cents>=100"],
  api_keys: ["status=ANYARRAY['active','archived']"],
};
const primary: Record<string, string> = { accounts: "id", api_keys: "id", account_api_keys: "account_id,api_key_id", sessions: "token_hash", rate_limits: "key", audit_events: "id" };
const foreign = [
  ["api_keys", "created_by", "accounts", "id", "a"],
  ["account_api_keys", "account_id", "accounts", "id", "c"],
  ["account_api_keys", "api_key_id", "api_keys", "id", "c"],
  ["account_api_keys", "assigned_by", "accounts", "id", "a"],
  ["sessions", "account_id", "accounts", "id", "c"],
  ["audit_events", "actor_account_id", "accounts", "id", "a"],
];
const indexes: [string, string, boolean, string | null][] = [
  ["accounts", "email", true, null], ["accounts", "role", true, "role='root'"], ["api_keys", "key_id", true, null],
  ["sessions", "account_id", false, null], ["sessions", "expires_at", false, null],
  ["account_api_keys", "account_id,api_key_id", true, null], ["account_api_keys", "api_key_id", false, null],
  ["audit_events", "created_at", false, null], ["audit_events", "actor_account_id,created_at", false, null],
];

export async function inspectContract(tx: postgres.TransactionSql): Promise<ContractResult> {
  const relations = await tx<{ name: string; oid: number; kind: string; rls: boolean; access: boolean }[]>`
    SELECT c.relname AS name, c.oid, c.relkind AS kind, c.relrowsecurity AS rls,
      has_schema_privilege('public','USAGE') AND
      has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT') AND
      (c.relname = 'audit_events' OR (has_table_privilege(c.oid,'UPDATE') AND has_table_privilege(c.oid,'DELETE'))) AS access
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY(${tables})`;
  const attrs = await tx<{ table: string; name: string; type: string; required: boolean; default: string | null }[]>`
    SELECT c.relname AS table,a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull AS required,pg_get_expr(d.adbin,d.adrelid) AS default
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND c.relname=ANY(${tables}) AND a.attnum>0 AND NOT a.attisdropped`;
  const constraints = await tx<{ table: string; kind: string; valid: boolean; deferred: boolean; keys: string[]; target: string | null; target_schema: string | null; target_keys: string[]; deletion: string; updating: string; expression: string | null }[]>`
    SELECT c.relname AS table,k.contype AS kind,k.convalidated AS valid,k.condeferrable AS deferred,
      ARRAY(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY u(num,pos) JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=u.num ORDER BY u.pos) AS keys,
      f.relname AS target,fn.nspname AS target_schema,
      ARRAY(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY u(num,pos) JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=u.num ORDER BY u.pos) AS target_keys,
      k.confdeltype AS deletion,k.confupdtype AS updating,pg_get_expr(k.conbin,k.conrelid) AS expression
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_class f ON f.oid=k.confrelid LEFT JOIN pg_namespace fn ON fn.oid=f.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY(${tables})`;
  const ix = await tx<{ table: string; unique: boolean; valid: boolean; ready: boolean; immediate: boolean; keys: string[]; predicate: string | null; method: string }[]>`
    SELECT c.relname AS table,i.indisunique AS unique,i.indisvalid AS valid,i.indisready AS ready,i.indimmediate AS immediate,
      ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY u(num,pos) JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=u.num WHERE u.pos<=i.indnkeyatts ORDER BY u.pos) AS keys,
      pg_get_expr(i.indpred,i.indrelid) AS predicate,am.amname AS method
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_am am ON am.oid=ic.relam
    WHERE n.nspname='public' AND c.relname=ANY(${tables})`;
  const issues: string[] = [];
  let missing = false;
  for (const [table, groups] of Object.entries(columns)) {
    const relation = relations.find(r => r.name === table);
    if (!relation) { missing = true; issues.push(`${table}:missing`); continue; }
    if (relation.kind !== "r" || relation.rls) issues.push(`${table}:relation`);
    for (const [group, names] of Object.entries(groups)) for (const name of names.split(" ")) {
      const attr = attrs.find(a => a.table === table && a.name === name);
      const type = group.toLowerCase().includes("integer") ? "integer" : "text";
      if (!attr || attr.type !== type || attr.required !== !group.startsWith("optional")) issues.push(`${table}.${name}:column`);
    }
    if (!constraints.some(k => k.table === table && k.kind === "p" && k.valid && !k.deferred && k.keys.join(",") === primary[table])) issues.push(`${table}:primary`);
  }
  for (const [table, name, expected] of [["accounts", "status", "'active'"], ["api_keys", "status", "'active'"], ["accounts", "must_change_password", "0"], ["audit_events", "metadata_json", "'{}'"]]) {
    if (normalize(attrs.find(a => a.table === table && a.name === name)?.default ?? "") !== expected) issues.push(`${table}.${name}:default`);
  }
  for (const [table, expressions] of Object.entries(checks)) for (const expr of expressions) {
    if (!constraints.some(k => k.table === table && k.kind === "c" && k.valid && normalize(k.expression ?? "") === expr)) issues.push(`${table}:check`);
  }
  for (const [table, key, target, targetKey, deletion] of foreign) {
    if (!constraints.some(k => k.table === table && k.kind === "f" && k.valid && !k.deferred && k.keys.join(",") === key && k.target === target && k.target_schema === "public" && k.target_keys.join(",") === targetKey && k.deletion === deletion && k.updating === "a")) issues.push(`${table}.${key}:foreign`);
  }
  for (const [table, keys, unique, predicate] of indexes) {
    if (!ix.some(i => i.table === table && i.valid && i.ready && i.immediate && i.method === "btree" && (!unique || i.unique) && i.keys.join(",") === keys && normalize(i.predicate ?? "") === (predicate ?? ""))) issues.push(`${table}:index`);
  }
  return { schema: missing ? "missing" : issues.length ? "incompatible" : "compatible", permissions: relations.length !== tables.length ? "unknown" : relations.every(r => r.access) ? "sufficient" : "insufficient", issues };
}
