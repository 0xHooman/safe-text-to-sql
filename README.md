# safe-text-to-sql

[![CI](https://github.com/0xHooman/safe-text-to-sql/actions/workflows/ci.yml/badge.svg)](https://github.com/0xHooman/safe-text-to-sql/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

Let an LLM answer plain-English questions over a **multi-tenant Postgres database** without letting it write data, read another tenant's rows, or present a wrong number as fact.

It was extracted from a production CRM assistant. That assistant could see only 8 of its 74 tables, so it kept guessing. After switching to this approach it could see every table, safely.

## How it stays safe

The model writes SQL. It never chooses the tenant and can't bypass any of these layers:

| Layer | What it does | Enforced by |
|---|---|---|
| 1. Static gate | One statement, `SELECT`/`WITH` only, no write keywords, no comments, no system catalogs, no schema-qualified names (quoted or not), every table on the allow-list | This library |
| 2. Tenant lock | Every reachable table is **shadowed by a CTE** filtered to the tenant, so `FROM orders` can only resolve to this tenant's rows. The tenant id is a bound parameter. | Postgres name resolution |
| 3. Secret columns | Passwords, tokens and keys are replaced with `NULL` inside those CTEs, so they can't be read even if selected by name | Postgres |
| 4. Read-only + timeout | `BEGIN TRANSACTION READ ONLY` plus `statement_timeout`. Even if every check above failed, nothing can be written and nothing can hang. | Postgres |
| 5. Answer review | A second model pass looks for a concrete defect (wrong join, wrong date column, a missing filter). A `WRONG` verdict downgrades the answer to `exact: false`. | This library |

Tables are **fail-closed**. A table is reachable only if it has the tenant column, has an explicit indirect scope through a parent table, or is listed as global. Tables added later are blocked until you decide otherwise.

## Use

```ts
import { Pool } from 'pg';
import { createSafeSql } from 'safe-text-to-sql';

const sql = createSafeSql({
  pool: new Pool({ connectionString: process.env.DATABASE_URL }),
  writer: (messages) => callYourModel(messages),   // any chat model; returns the reply text
  config: {
    tenantColumn: 'organizationId',
    excludedTables: ['_prisma_migrations', 'app_secrets'],
    secretColumns: { users: ['password'], integrations: ['accessToken'] },
    indirectScopes: {
      order_items: `SELECT %COLS% FROM public.order_items t
                    JOIN public.orders p ON p.id = t."orderId"
                    WHERE p."organizationId" = %TENANT%`,
    },
    globalTables: ['plans'],
    hints: `
      orders."updatedAt" is the last edit, NOT when the order shipped - use shipments."shippedAt".
      The business runs on Asia/Kolkata time.`,
  },
});

const res = await sql.ask('How many orders shipped late last week?', currentUser.organizationId);
if (!res.exact) console.log("Can't answer that exactly:", res.error);
else console.log(res.rows, res.verified ? '(reviewed)' : '(not independently confirmed)');
```

With [llm-provider-adapter](https://github.com/0xHooman/llm-provider-adapter):

```ts
const writer = async (messages) => (await claude.chat({ messages, model: 'claude-sonnet-5-5' })).content ?? '';
```

## Lessons built in

- **Refusing or guessing is usually an access problem, not a model problem.** The assistant was blind to the table holding stage history, so it measured "time at stage" from `updatedAt` and over-reported a delay three-fold.
- **Domain hints beat a bigger model.** Most wrong answers came from the same few traps: which column means "owner", a status taken as proof of payment, a missed call counted without its direction. Write them into `hints`.
- **A safe query isn't a correct one.** That's why the review step exists.
- **Quoted identifiers are a real bypass.** `"public"."users"` resolves past a same-named CTE to the real table. The gate rejects schema-qualified names in quoted and unquoted forms, and the tests cover both.

## Test

```bash
npm install
npm test
```

There are 15 tests covering the gate, the tenant wrapper, verdict parsing and the full `ask()` flow against an in-memory pool.

## Licence

MIT
