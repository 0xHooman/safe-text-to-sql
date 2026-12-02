import { ColumnInfo, PreparedSchema, SafeSqlConfig } from './types';

const IDENT = /^[a-z_][a-z0-9_]*$/;

function columnList(table: string, cols: ColumnInfo[], cfg: SafeSqlConfig): string {
  const secrets = new Set(cfg.secretColumns?.[table] || []);
  if (!secrets.size) return 't.*';
  return cols
    .map((c) => (secrets.has(c.name) ? `NULL::${c.type} AS "${c.name}"` : `t."${c.name}"`))
    .join(', ');
}

function cteBody(table: string, cols: ColumnInfo[], cfg: SafeSqlConfig): string | null {
  const schema = cfg.schema || 'public';
  const colList = columnList(table, cols, cfg);
  const indirect = cfg.indirectScopes?.[table];
  if (indirect) return indirect.replace('%COLS%', colList).replace(/%TENANT%/g, '$1');
  if (cols.some((c) => c.name === cfg.tenantColumn)) {
    return `SELECT ${colList} FROM ${schema}.${table} t WHERE t."${cfg.tenantColumn}" = $1`;
  }
  if (cfg.globalTables?.includes(table)) return `SELECT ${colList} FROM ${schema}.${table} t`;
  return null; // no safe way to scope it, so it is not exposed
}

function buildBrief(reachable: Record<string, ColumnInfo[]>, cfg: SafeSqlConfig): string {
  const priority = (cfg.priorityTables || []).filter((t) => reachable[t]);
  const rest = Object.keys(reachable).filter((t) => !priority.includes(t)).sort();
  const line = (t: string) => `${t}(${reachable[t].map((c) => c.name).join(', ')})`;
  return [
    'You write ONE PostgreSQL SELECT query that answers the user\'s question.',
    '',
    `Every table below is ALREADY filtered to the current tenant. Never filter on "${cfg.tenantColumn}" yourself.`,
    cfg.hints ? `\n${cfg.hints.trim()}\n` : '',
    'RULES:',
    '- Output ONLY the SQL. No markdown fences, no explanation, no trailing semicolon.',
    '- One statement. SELECT or WITH ... SELECT only.',
    '- Prefer aggregates (COUNT/SUM/AVG/GROUP BY). Only list raw rows if a list was asked for.',
    '- Never schema-qualify table names. Always use explicit JOINs, never comma joins.',
    '- If the question cannot be answered from these tables, output exactly: CANNOT_ANSWER',
    '',
    priority.length ? `MAIN TABLES:\n${priority.map(line).join('\n')}\n` : '',
    `${priority.length ? 'OTHER TABLES' : 'TABLES'}:\n${rest.map(line).join('\n')}`,
  ].join('\n');
}

/**
 * Turn the live column list into: which tables are reachable, which are
 * blocked, the tenant-lock CTEs and the model's brief.
 *
 * Fail-closed: a table is reachable only if it can be scoped to the tenant
 * (or is explicitly global). Anything else - including tables added after
 * this code was written - is blocked automatically.
 */
export function prepareSchema(columns: { table: string; column: string; type: string }[], cfg: SafeSqlConfig): PreparedSchema {
  const all: Record<string, ColumnInfo[]> = {};
  for (const r of columns) (all[r.table] ||= []).push({ name: r.column, type: r.type });

  const excluded = new Set(cfg.excludedTables || []);
  const reachable: Record<string, ColumnInfo[]> = {};
  const blocked: string[] = [];
  const ctes: string[] = [];

  for (const table of Object.keys(all).sort()) {
    const body = !excluded.has(table) && IDENT.test(table) ? cteBody(table, all[table], cfg) : null;
    if (!body) { blocked.push(table); continue; }
    reachable[table] = all[table];
    ctes.push(`${table} AS (${body})`);
  }

  return { reachable, blocked, ctePrefix: ctes.join(',\n'), brief: buildBrief(reachable, cfg) };
}

/** The information_schema query whose rows prepareSchema expects. */
export const COLUMNS_QUERY = `
  SELECT table_name AS "table", column_name AS "column", data_type AS "type"
    FROM information_schema.columns
   WHERE table_schema = $1
   ORDER BY table_name, ordinal_position`;
