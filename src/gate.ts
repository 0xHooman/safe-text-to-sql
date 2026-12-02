import { PreparedSchema } from './types';

/**
 * Words that have no business in a read-only question. Matched as whole words
 * anywhere in the text, so a column called "updated_at" is fine but UPDATE is
 * not. INTO blocks SELECT ... INTO (which creates a table).
 */
const FORBIDDEN = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|vacuum|reindex|call|merge|refresh|lock|reset|prepare|execute|listen|notify|dblink|pg_sleep|pg_read_file|pg_ls_dir|lo_import|lo_export|into)\b/i;

export type GateResult = { ok: true; sql: string } | { ok: false; reason: string };

/**
 * Static check of model-written SQL. This is a filter in front of the real
 * guarantees (read-only transaction, tenant CTEs), not a replacement for them.
 * It is deliberately conservative: a false refusal costs a "can't answer",
 * a false accept could cost a data leak.
 */
export function gate(raw: string, schema: PreparedSchema, rowLimit = 500): GateResult {
  let sql = String(raw || '').trim()
    .replace(/^```(?:sql)?/i, '').replace(/```$/, '').trim()
    .replace(/;+\s*$/, '').trim();

  if (!sql) return { ok: false, reason: 'empty query' };
  if (/CANNOT_ANSWER/i.test(sql)) return { ok: false, reason: 'the question cannot be answered from the available tables' };
  if (sql.includes(';')) return { ok: false, reason: 'multiple statements are not allowed' };
  if (sql.includes('--') || sql.includes('/*')) return { ok: false, reason: 'comments are not allowed' };
  if (!/^(select|with)\b/i.test(sql)) return { ok: false, reason: 'only SELECT queries are allowed' };
  if (FORBIDDEN.test(sql)) return { ok: false, reason: 'query contains a non-read-only keyword' };
  if (/\b(pg_catalog|information_schema)\b/i.test(sql) || /\bpg_[a-z_]+\s*\(/i.test(sql)) {
    return { ok: false, reason: 'system tables and functions are not allowed' };
  }
  // Schema-qualified names would reach the REAL table and skip the tenant CTE.
  // Covers the quoted form too: `"public"."users"` (a quote, then a dot).
  // Quoted columns after an alias (`t."createdAt"`) are still allowed.
  if (/\b(public|pg_catalog|pg_toast|information_schema)"?\s*\./i.test(sql) || /"\s*\./.test(sql)) {
    return { ok: false, reason: 'schema-qualified names are not allowed' };
  }

  // A blocked table must not appear ANYWHERE - this also closes the comma-join
  // hole (`FROM orders, secrets`), which a FROM/JOIN-only scan would miss.
  for (const bad of schema.blocked) {
    if (new RegExp(`\\b${bad}\\b`, 'i').test(sql)) return { ok: false, reason: `table "${bad}" is not available` };
  }

  // Every FROM / JOIN target must be a reachable table or a CTE the query defines.
  const cteNames = new Set<string>();
  const cteRe = /(?:with|,)\s+([a-z_][a-z0-9_]*)\s+as\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = cteRe.exec(sql)) !== null) cteNames.add(m[1].toLowerCase());

  // Quoted targets (`FROM "orders"`) are checked too, not skipped.
  const refRe = /\b(?:from|join)\s+"?([a-z_][a-z0-9_]*)"?/gi;
  while ((m = refRe.exec(sql)) !== null) {
    const t = m[1].toLowerCase();
    if (!schema.reachable[t] && !cteNames.has(t)) return { ok: false, reason: `table "${t}" is not available` };
  }

  if (!/\blimit\s+\d+/i.test(sql)) sql += ` LIMIT ${rowLimit}`;
  return { ok: true, sql };
}

/**
 * Tenant lock by CTE shadowing: every reachable table name is redefined as a
 * CTE that is pre-filtered to the tenant ($1). The model's `FROM orders`
 * therefore resolves to the filtered CTE, never the real table. All tables are
 * shadowed, not just the ones spotted in the text, so a parsing mistake can
 * never expose an unfiltered table. Unused CTEs cost Postgres nothing.
 */
export function tenantWrap(sql: string, schema: PreparedSchema): string {
  if (/^with\b/i.test(sql)) return `WITH ${schema.ctePrefix},\n${sql.replace(/^with\s+/i, '')}`;
  return `WITH ${schema.ctePrefix}\n${sql}`;
}
