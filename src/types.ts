export interface ColumnInfo {
  name: string;
  type: string;
}

export interface SafeSqlConfig {
  /** Column that holds the tenant id on tenant-owned tables, e.g. "organizationId". */
  tenantColumn: string;
  /** Tables the model may never see, even if they carry the tenant column. */
  excludedTables?: string[];
  /**
   * Columns forced to NULL inside the tenant CTEs, so they cannot be read even
   * if the model selects them by name. e.g. { users: ['password'] }
   */
  secretColumns?: Record<string, string[]>;
  /**
   * Tables WITHOUT the tenant column that can still be scoped through a parent.
   * Write a SELECT with two placeholders: %COLS% (the column list, with secrets
   * nulled) and %TENANT% (the tenant parameter). Alias the scoped table as `t`.
   *
   *   order_items: `SELECT %COLS% FROM public.order_items t
   *                 JOIN public.orders p ON p.id = t."orderId"
   *                 WHERE p."organizationId" = %TENANT%`
   */
  indirectScopes?: Record<string, string>;
  /** Shared reference tables with no tenant data (plans, countries...), exposed unfiltered. */
  globalTables?: string[];
  /** Database schema to read. Default "public". */
  schema?: string;
  /** Appended as LIMIT when the query has none. Default 500. */
  rowLimit?: number;
  /** Postgres statement_timeout for each query. Default 10000 ms. */
  timeoutMs?: number;
  /**
   * Domain knowledge for the SQL-writing model: which column means what, enum
   * values, traps ("updatedAt is not when the status changed"), time zone.
   * This is where most of the accuracy comes from.
   */
  hints?: string;
  /** Tables listed first in the schema brief. */
  priorityTables?: string[];
}

export interface PreparedSchema {
  /** Tables the model may query, with their columns. */
  reachable: Record<string, ColumnInfo[]>;
  /** Real tables that must not appear anywhere in a query. */
  blocked: string[];
  /** `name AS (tenant-filtered select), ...` - shadows every reachable table. */
  ctePrefix: string;
  /** The brief handed to the SQL-writing model. */
  brief: string;
}

export interface LLMMessage {
  role: 'system' | 'user';
  content: string;
}

/** Any chat model: given messages, return the reply text. */
export type Complete = (messages: LLMMessage[]) => Promise<string>;

export type Verdict = 'correct' | 'wrong' | 'risky' | 'unavailable';

export interface AskResult {
  /** false = do not present these figures as fact. */
  exact: boolean;
  verified?: boolean;
  verdict?: Verdict;
  reason?: string;
  sql?: string;
  rows?: Record<string, unknown>[];
  rowCount?: number;
  truncated?: boolean;
  error?: string;
}
