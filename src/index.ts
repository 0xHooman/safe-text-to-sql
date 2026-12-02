import { gate, tenantWrap } from './gate';
import { COLUMNS_QUERY, prepareSchema } from './schema';
import { AskResult, Complete, PreparedSchema, SafeSqlConfig } from './types';
import { verifyAnswer } from './verify';

export * from './types';
export { gate, tenantWrap } from './gate';
export { prepareSchema, COLUMNS_QUERY } from './schema';
export { verifyAnswer, parseVerdict } from './verify';

/** The bit of `pg.Pool` this library uses. */
export interface PoolLike {
  connect(): Promise<{
    query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
    release(): void;
  }>;
}

export interface SafeSqlOptions {
  pool: PoolLike;
  /** Writes the SQL. A stronger model pays off here; the call is rare and short. */
  writer: Complete;
  /** Reviews the SQL. Defaults to the writer. Pass null to skip verification. */
  reviewer?: Complete | null;
  config: SafeSqlConfig;
}

function jsonSafe(rows: any[]): Record<string, unknown>[] {
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      o[k] = typeof v === 'bigint' ? Number(v) : v instanceof Date ? v.toISOString() : v;
    }
    return o;
  });
}

/**
 * Ask questions of a multi-tenant Postgres database in plain English.
 *
 * Safety comes in layers, and the model can bypass none of them:
 *  1. Static gate: one SELECT, no write keywords, no comments, no system or
 *     blocked tables, no schema-qualified names, every table known.
 *  2. Tenant lock: every table is shadowed by a CTE filtered to the tenant.
 *     The tenant id is a bound parameter the model never sees or writes.
 *  3. Secret columns are NULLed inside those CTEs.
 *  4. READ ONLY transaction + statement_timeout, enforced by Postgres itself:
 *     even if every check above failed, a write cannot happen and a query
 *     cannot hang.
 *  5. An independent review of the answer's logic (optional).
 * Any doubt returns exact:false, so the caller can say "I can't answer that
 * exactly" instead of guessing.
 */
export function createSafeSql(opts: SafeSqlOptions) {
  const { pool, writer, config } = opts;
  const reviewer = opts.reviewer === undefined ? writer : opts.reviewer;
  const rowLimit = config.rowLimit ?? 500;
  const timeoutMs = Math.max(1, Math.floor(config.timeoutMs ?? 10_000));
  let prepared: Promise<PreparedSchema> | null = null;

  async function loadSchema(): Promise<PreparedSchema> {
    prepared ||= (async () => {
      const client = await pool.connect();
      try {
        const { rows } = await client.query(COLUMNS_QUERY, [config.schema || 'public']);
        return prepareSchema(rows, config);
      } finally {
        client.release();
      }
    })().catch((e) => { prepared = null; throw e; });
    return prepared;
  }

  async function run(sql: string, tenantId: string): Promise<any[]> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      const { rows } = await client.query(sql, [tenantId]);
      await client.query('COMMIT');
      return rows;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async function ask(question: string, tenantId: string): Promise<AskResult> {
    question = String(question || '').trim();
    if (!question) return { exact: false, error: 'no question supplied' };
    if (!tenantId) return { exact: false, error: 'no tenant id supplied' };

    let schema: PreparedSchema;
    try {
      schema = await loadSchema();
    } catch (e: any) {
      return { exact: false, error: `could not read the schema: ${e?.message || e}` };
    }

    let draft: string;
    try {
      draft = await writer([{ role: 'system', content: schema.brief }, { role: 'user', content: question }]);
    } catch (e: any) {
      return { exact: false, error: `could not write a query: ${e?.message || e}` };
    }

    const checked = gate(draft, schema, rowLimit);
    if (!checked.ok) return { exact: false, error: checked.reason, sql: draft.slice(0, 400) };

    let rows: Record<string, unknown>[];
    try {
      rows = jsonSafe(await run(tenantWrap(checked.sql, schema), tenantId));
    } catch (e: any) {
      return { exact: false, error: `the query could not run safely: ${String(e?.message || e).slice(0, 300)}`, sql: checked.sql };
    }

    const base = { sql: checked.sql, rows, rowCount: rows.length, truncated: rows.length >= rowLimit };
    if (!reviewer) return { exact: true, verified: false, verdict: 'unavailable', ...base };

    const { verdict, reason } = await verifyAnswer(reviewer, question, checked.sql, rows, config.hints);
    if (verdict === 'wrong') return { exact: false, verified: false, verdict, reason, error: `verification failed: ${reason}`, ...base };
    return { exact: true, verified: verdict === 'correct', verdict, reason, ...base };
  }

  return { ask, loadSchema };
}
