import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate, tenantWrap } from '../src/gate';
import { prepareSchema } from '../src/schema';
import { parseVerdict } from '../src/verify';
import { createSafeSql, PoolLike } from '../src/index';

const columns = [
  { table: 'orders', column: 'id', type: 'text' },
  { table: 'orders', column: 'tenant_id', type: 'text' },
  { table: 'orders', column: 'total', type: 'numeric' },
  { table: 'users', column: 'id', type: 'text' },
  { table: 'users', column: 'tenant_id', type: 'text' },
  { table: 'users', column: 'password', type: 'text' },
  { table: 'order_items', column: 'order_id', type: 'text' },
  { table: 'order_items', column: 'sku', type: 'text' },
  { table: 'audit_secrets', column: 'tenant_id', type: 'text' },
  { table: 'orphan_table', column: 'x', type: 'int' },
  { table: 'plans', column: 'name', type: 'text' },
];

const schema = prepareSchema(columns, {
  tenantColumn: 'tenant_id',
  excludedTables: ['audit_secrets'],
  secretColumns: { users: ['password'] },
  indirectScopes: {
    order_items: 'SELECT %COLS% FROM public.order_items t JOIN public.orders p ON p.id = t.order_id WHERE p.tenant_id = %TENANT%',
  },
  globalTables: ['plans'],
});

test('only safely scopable tables are reachable (fail-closed)', () => {
  assert.deepEqual(Object.keys(schema.reachable).sort(), ['order_items', 'orders', 'plans', 'users']);
  assert.deepEqual(schema.blocked.sort(), ['audit_secrets', 'orphan_table']);
});

test('secret columns are NULLed inside the tenant CTE', () => {
  assert.match(schema.ctePrefix, /NULL::text AS "password"/);
  assert.match(schema.ctePrefix, /users AS \(SELECT .* WHERE t\."tenant_id" = \$1\)/);
});

test('indirect scopes get the tenant parameter', () => {
  assert.match(schema.ctePrefix, /order_items AS \(SELECT t\.\* FROM public\.order_items t JOIN .* = \$1\)/);
});

const accepts = (sql: string) => assert.equal(gate(sql, schema).ok, true, sql);
const rejects = (sql: string, why: RegExp) => {
  const r = gate(sql, schema);
  assert.equal(r.ok, false, sql);
  if (!r.ok) assert.match(r.reason, why, sql);
};

test('plain analytical queries pass and get a LIMIT', () => {
  const r = gate('SELECT count(*)::int FROM orders', schema);
  assert.deepEqual(r, { ok: true, sql: 'SELECT count(*)::int FROM orders LIMIT 500' });
  accepts('WITH big AS (SELECT * FROM orders WHERE total > 100) SELECT count(*) FROM big');
  accepts('SELECT o.id, i.sku FROM orders o JOIN order_items i ON i.order_id = o.id LIMIT 10');
  accepts('SELECT t."createdAt" FROM orders t');
});

test('writes and multiple statements are refused', () => {
  rejects('DELETE FROM orders', /only SELECT/);
  rejects('SELECT 1; DROP TABLE orders', /multiple statements/);
  rejects('SELECT * INTO copy FROM orders', /non-read-only/);
  rejects('WITH x AS (UPDATE orders SET total = 0 RETURNING *) SELECT * FROM x', /non-read-only/);
});

test('comments, system catalogs and sleep are refused', () => {
  rejects('SELECT * FROM orders -- hi', /comments/);
  rejects('SELECT * FROM pg_catalog.pg_user', /system/);
  rejects('SELECT pg_sleep(10)', /non-read-only|system/);
});

test('blocked tables are refused anywhere, including comma joins', () => {
  rejects('SELECT * FROM audit_secrets', /not available/);
  rejects('SELECT * FROM orders, audit_secrets', /not available/);
});

test('unknown tables are refused', () => {
  rejects('SELECT * FROM invoices', /not available/);
});

test('schema-qualified names are refused, quoted or not', () => {
  rejects('SELECT * FROM public.users', /schema-qualified/);
  rejects('SELECT password FROM "public"."users"', /schema-qualified/);
  rejects('SELECT password FROM "public".users', /schema-qualified/);
  rejects('SELECT password FROM public . users', /schema-qualified/);
});

test('quoted table names are still checked against the allow-list', () => {
  rejects('SELECT * FROM "invoices"', /not available/);
  accepts('SELECT * FROM "orders"');
});

test('tenantWrap shadows every table, with or without the query\'s own WITH', () => {
  assert.match(tenantWrap('SELECT 1', schema), /^WITH order_items AS/);
  const w = tenantWrap('WITH a AS (SELECT 1) SELECT * FROM a', schema);
  assert.match(w, /^WITH order_items AS[\s\S]*,\na AS \(SELECT 1\)/);
});

test('verdict parsing', () => {
  assert.deepEqual(parseVerdict('VERDICT: WRONG\nREASON: counts rows, not customers'), { verdict: 'wrong', reason: 'counts rows, not customers' });
  assert.equal(parseVerdict('no idea').verdict, 'unavailable');
});

/** An in-memory pool that records what was sent. */
function fakePool(result: any[]): PoolLike & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async connect() {
      return {
        async query(sql: string) {
          sent.push(sql);
          if (sql.includes('information_schema')) return { rows: columns };
          if (sql.startsWith('WITH')) return { rows: result };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

test('ask(): runs read-only with a timeout, tenant-wrapped, then reviews', async () => {
  const pool = fakePool([{ n: 3n }]);
  const sql = createSafeSql({
    pool,
    config: { tenantColumn: 'tenant_id', timeoutMs: 5000 },
    writer: async () => 'SELECT count(*) AS n FROM orders',
    reviewer: async () => 'VERDICT: CORRECT\nREASON: faithfully answers the question',
  });
  const res = await sql.ask('how many orders?', 'tenant-1');
  assert.equal(res.exact, true);
  assert.equal(res.verified, true);
  assert.deepEqual(res.rows, [{ n: 3 }]);
  assert.ok(pool.sent.includes('BEGIN TRANSACTION READ ONLY'));
  assert.ok(pool.sent.includes('SET LOCAL statement_timeout = 5000'));
});

test('ask(): a WRONG verdict downgrades the answer', async () => {
  const sql = createSafeSql({
    pool: fakePool([{ n: 1 }]),
    config: { tenantColumn: 'tenant_id' },
    writer: async () => 'SELECT count(*) AS n FROM orders',
    reviewer: async () => 'VERDICT: WRONG\nREASON: ignores the date range',
  });
  const res = await sql.ask('orders this week?', 't');
  assert.equal(res.exact, false);
  assert.match(String(res.error), /ignores the date range/);
});

test('ask(): a refused query never reaches the database', async () => {
  const pool = fakePool([]);
  const sql = createSafeSql({ pool, config: { tenantColumn: 'tenant_id' }, writer: async () => 'DROP TABLE orders', reviewer: null });
  const res = await sql.ask('drop it', 't');
  assert.equal(res.exact, false);
  assert.ok(!pool.sent.some((s) => s.startsWith('WITH') || s.startsWith('DROP')));
});
