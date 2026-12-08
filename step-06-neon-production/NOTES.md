# Step 06: Production Data Tools on Neon

**Live MCP endpoint:** `https://learn-mcp-step-06.hudaib.workers.dev/mcp`

---

## The problem this step solves

Step 5 proved the data model. This step makes it production-grade on Neon: the Worker
reaches the database through **Hyperdrive** (a warm connection pool at the edge, not one
cold handshake per tool call), gains the two tools a sales team actually pages through
(`list_orders`, `get_sales_summary`) plus `create_order`, and — the heart of the step —
the **database itself** starts enforcing tenant isolation with row-level security, so a
query that forgets its company filter cannot leak, even when written tomorrow under
pressure.

---

## Three branches, one project, two roles

The same Neon project holds three branches, so a later migration or a destructive test
can never break work that is still being graded:

| Branch | Used by | Never used by |
|---|---|---|
| `step-06` | production (Hyperdrive origin), `npm run db:migrate` | `--fresh` (it refuses) |
| `step-06-test` | `npm test` only — dropped and rebuilt every run | anything permanent |
| `step-06-dev` | `wrangler dev`, `npm run db:migrate -- --dev` | tests |

Two roles, created by migration `0005` as plain SQL (not through the Neon console —
console-created roles are enrolled in `neon_superuser`, which carries BYPASSRLS):

| Role | Can do | Cannot do |
|---|---|---|
| `neondb_owner` | everything (runs migrations, has BYPASSRLS) | — |
| `learn_mcp_connector` | SELECT/INSERT/UPDATE/DELETE on business tables, schema USAGE | BYPASSRLS, TRUNCATE, CREATE/ALTER, `schema_migrations` (revoked in `0006`) |

The connector's password never lives in a migration file: `0005` creates the role
without one, and `scripts/set-connector-password.ts` runs `ALTER ROLE … PASSWORD` from
`CONNECTOR_PASSWORD` in the git-ignored `.dev.vars`. (`ALTER ROLE` cannot take query
parameters — the value is escaped into the statement text, and the script's header says
so honestly.)

**Hyperdrive:** config `learn-mcp-step-06-db`, origin = the direct endpoint of the
`step-06` branch as the connector, **query caching disabled** (a tenant's row must never
be served from a cache that outlives the request that justified it). `src/db.ts` resolves
`env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL`; locally, `wrangler dev` gets the
dev branch's connector URL from `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.

---

## Row-level security: the database is the guard

Migration `0006_row_level_security.sql` on all nine tables that carry `org_id` (five
business + four staging — staging rows are company data too):

- **ENABLE** turns the policies on; **FORCE** applies them to the table *owner* too, so
  owning the table is not a way around them.
- **One policy, no `TO` clause** → it governs every role equally (`pg_policy.polroles =
  '{0}'` = PUBLIC, verified by a test, not by trusting the file).
- `USING (org_id = current_setting('app.tenant_id', true))` picks which rows a
  SELECT/UPDATE/DELETE may touch; the same expression as `WITH CHECK` picks which rows an
  INSERT/UPDATE may write.
- No company set → `current_setting(...)` is NULL → `org_id = NULL` is never true →
  **the answer is the empty table, never the whole table.** Fail closed.

**`forTenant(ctx, fn)` in `src/tenant.ts`** is the only way a tool touches business data:
`BEGIN` → `set_config('app.tenant_id', $1, true)` with the verified token's company as a
**parameter** → run the work → `COMMIT` (or `ROLLBACK` on a throw). Three reasons the
setting is transaction-local (`true`): it lives exactly as long as the transaction, the
pooled connection returns to Hyperdrive's pool with the setting *cleared*, so the next
request on that connection cannot inherit a company; and every tool gets atomicity for
free (a `create_order` failure rolls back header and lines together).

**Facts I verified against the live test branch, not assumed:**

- The owner (`neondb_owner`) has `rolbypassrls = true`, and **BYPASSRLS wins over FORCE**
  — a probe showed the owner reading 1,339 orders with *no* company set and with every
  company set. That is exactly why the query check can use the owner to see both
  companies at once, and why FORCE is the *second* belt: the day the owner loses
  BYPASSRLS, the policies still bind it.
- Despite that, `seed.ts` and future data-loading migrations still call `set_config`
  themselves, as the step requires — the guarantee must not depend on one attribute.
- **TRUNCATE is not covered by row-level security** (lesson 19.10), so `0006` revokes it
  from *both* roles — the connector never had it (0005), and the owner's implicit right
  was revocable too (probed before writing the migration: `has_table_privilege` went
  false for both).
- Lesson 19.10's other gaps: every "not found" answer is worded identically whether the
  row is missing or another company's (the matrix proves it with customer `999999`,
  which *is* real — of `victim-org`); no SECURITY DEFINER function, no view, no
  materialized view exists (a test fails the day one appears); errors and log lines carry
  no rows; and the connector has no access to `schema_migrations` at all.

---

## The two checks, and why both exist

**The data matrix** (`test/data-matrix.test.ts`) — lesson 19.12. Two real companies:
`demo-stockroom` (rich, seeded by the migrations) and `victim-org` (a small second
company with a complete foreign-key chain planted by `test/db/global-setup.ts`, every
table carrying its rows). Each of the nine tables gets nine cells: read as A, read as V,
read with **no** company (must be zero rows), INSERT A's foreign row (must be refused by
WITH CHECK), unfiltered UPDATE (must touch exactly the caller's rows), UPDATE/DELETE
aimed at the other company (must reach zero rows), move a row to a third company (must
be refused), and a final count proving nothing leaked through. Then the same treatment
for every tool through real MCP calls, as each company.

**The query check** (`test/query-check.test.ts`) — the check *of the queries
themselves*. Every statement the tools run is exported from `src/sales.ts` and
`src/orders.ts`, and this test runs each one **as the owner, with no company ever set**
(role bypasses RLS, so nothing but the query's own `org_id` filter can separate the
runs), twice — once per company id. Same SQL, different company: the results must differ
and A's must carry no "Victim" name. Writes can't be run differentially, so
`create_order`'s INSERTs get the static check instead: the company is a column of the
insert and its first bound parameter.

---

## Planted-bug drill: which check catches which bug

Three bugs were planted one at a time, each caught with a targeted run
(`npx vitest run test/data-matrix.test.ts` / `test/query-check.test.ts`), then reverted:

| # | The planted bug | Caught by | The failure it showed |
|---|---|---|---|
| 1 | The `public.orders` policy keeps its `USING` but its `WITH CHECK` becomes `true` — an INSERT of another company's row is no longer refused | **The data matrix** (three cells) | `public.orders` cell: *"inserting another company's row was allowed — WITH CHECK is not working"* (the insert resolved instead of rejecting). The leaked row then showed up twice more: `list_orders` as V came back with **3** orders instead of 2 (the foreign `order_id 98765432` among them), and `create_order`'s final count was 4 instead of 3 |
| 2 | `list_orders`' query runs **outside `forTenant`** — no company is set on the connection | **The data matrix** (tool cell) | *"demo-stockroom has 1,336 orders but got an empty page: expected +0 to be 20"* — row-level security fail-closed to zero rows, so the tool silently returned nothing |
| 3 | `get_sales_summary`'s query loses the `org_id` clause **and its parameter** from its WHERE | **The query check** — the matrix passed it clean (14/14 green) | *"sales summary month: company A and company V got the SAME rows with row-level security bypassed — this statement has no org_id filter of its own"* — both runs returned the identical `2026-01, orders: 124, …` demo rows |

Why the split, in one line each:

- **Bug 1 is caught by the matrix because it is a POLICY bug** — `USING` only judges
  rows that already exist; an INSERT's new row is judged by `WITH CHECK`. (A policy with
  *no* `WITH CHECK` at all would not leak — PostgreSQL then checks new rows with
  `USING` — which is exactly why the drill planted `true`, the version that does leak.)
- **Bug 2 is caught by the matrix because it is a WIRING bug** — a tool that never sets
  the company gets zero rows back, and the matrix's tool cells require real data for the
  caller. The failure is loud but benign-looking: "no orders" instead of a leak.
- **Bug 3 is caught only by the query check because row-level security HIDES it** — the
  tool still runs inside `forTenant`, so the policy filters every row before the missing
  WHERE clause can matter, and every matrix cell looks correct. The query check removes
  the policy from the experiment (owner role, no company), and then the query's own
  filter is the only separator left — and there isn't one, so both companies get the
  same rows and the test fails. This is the bug that would sit unnoticed until a
  BYPASSRLS session (a migration, a console query) ran that statement and saw
  everything.

---

## Test runs (what actually happened)

- Before the drill: typecheck clean, **90/90 tests across 9 files** (7 files' worth of
  step-05 tests, the14 matrix cells-and-tools, the6 query checks, the7 role/catalog
  checks).
- Drill runs: bug 1 → matrix **3 failed / 14**; bug 2 → matrix **1 failed / 14**;
  bug 3 → matrix **14 passed** *and* query check **1 failed / 6** — the exact contrast
  the step asks for.
- One full-suite run during the drill window came back **8 failed / 90 in ~58 minutes**
  — a WAN/Neon slowdown (queries crawling past vitest's default 5 s timeouts), not a
  code regression: an immediate rerun was green at **90/90 in 147 s** with a clean
  typecheck, after all three plants were reverted (a grep for `DRILL PLANT` finds
  nothing).
- Migration `0006` applied to the production *and* dev branches: `npm run db:status`
  reports all six migrations applied.

---

## How I run it

```bash
npm run typecheck                 # wrangler types && tsc (no emit)
npm test                          # rebuilds the test branch, then 90 tests on real Neon
npm run db:status                 # applied vs pending, per database
npm run db:migrate                # apply what is missing (DATABASE_URL = step-06)
npm run db:migrate -- --dev       # same, against the dev branch (DEV_DATABASE_URL)
npm run db:migrate:fresh -- --test  # DROP + re-apply — refuses to run without --test
npm run db:set-connector-password # ALTER ROLE from CONNECTOR_PASSWORD (.dev.vars)
npm run db:seed -- --org <id>     # copy the demo data into MY company (see below)
```

- To find `<id>` (a one-off lookup in D1 — business data never lives there):
  `npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"`

- `DATABASE_URL` → the `step-06` production branch · `TEST_DATABASE_URL` → the
  disposable `step-06-test` branch (every `npm test` drops and rebuilds it) ·
  `DEV_DATABASE_URL` → the `step-06-dev` branch. All three plus `CONNECTOR_PASSWORD`
  live in `.dev.vars` (git-ignored); `.dev.vars.example` carries placeholders only.

---

## Deployed, and how to confirm it went through Hyperdrive

`npm run deploy` published the Worker to
`https://learn-mcp-step-06.hudaib.workers.dev` (version
`10067201-bbd7-4960-bf45-7c42db6119af`), after `npm run db:status` confirmed all six
migrations on the production branch. Two production-only secrets were set with
`wrangler secret put` — `BETTER_AUTH_SECRET` (48 random bytes) and `BETTER_AUTH_URL`
(the deployed URL); neither the connection string nor the connector password exists in
production. Verified live:

- `POST /mcp` without a token → **401** with
  `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`
  — the correct MCP OAuth challenge, not an error page.
- `/.well-known/oauth-protected-resource/mcp` → **200** (resource metadata).
- `/api/auth/.well-known/openid-configuration` → **200**, issuer = the deployed URL,
  `client_id_metadata_document_supported: true` (the2026-07-28 spec's preferred flow).

**Three ways to confirm the database traffic went through Hyperdrive, not a direct
connection:**

1. **Structural (already proven):** production has no other path. `wrangler.jsonc` binds
   only `HYPERDRIVE` and `DB` — there is no `DATABASE_URL` var — and
   `npx wrangler secret list` shows only the two auth secrets. `src/db.ts` resolves
   `env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL`; with the second one absent,
   every successful Neon query must have come from the Hyperdrive binding.
2. **Dashboard:** Cloudflare dashboard → **Hyperdrive** → config
   **`learn-mcp-step-06-db`** → Overview. The connection and query counters move while
   tools run — that pool (origin = the `step-06` direct endpoint, role
   `learn_mcp_connector`, caching disabled) is the only door to Neon.
3. **Live:** `npx wrangler tail` in the step folder while a tool call runs in Claude —
   the request log appears, and the Hyperdrive counters in (2) tick for the same call.

## Tested live in Claude and ChatGPT

Both clients against the deployed URL above:

1. **Connector added** (Claude: **Settings → Connectors → Add custom connector**;
   ChatGPT: **Settings → Apps → Create a custom connector**), then signed in with a new
   account — Better Auth's sign-up hook gave it a personal company automatically.
2. **The first `list_orders` came back with zero orders — and that was correct
   behaviour, not a bug.** The new company had no rows yet, and row-level security
   fail-closes to zero instead of showing the demo company's 1,336 orders (the same
   guarantee the drill tested). Fixed it the designed way: looked up the company id in
   D1 (`SELECT id, name FROM organization` → one row), then
   `npm run db:seed -- --org <that id>` copied **6,779 rows** into *my* company.
   Verified on the production branch:
   `SELECT org_id, count(*) FROM orders GROUP BY org_id` → `demo-stockroom = 1336`,
   my company = `1336`.
3. **Re-ran the prompts, both pages and the created order came back** — screenshots
   saved as `claude.png` and `chatgpt.png`.

The prompts that produced the screenshots (same features, different wording per client):

```text
Claude — paging:
List my orders, newest first — show me the first 20, then use the cursor to
pull the next 20 as well. For each page, tell me the first and last order id
so I can see the two pages don't overlap.

Claude — create:
Create an order for customer 1, dated 2026-06-03: two units of sku B-200.
Then list my newest orders again to confirm it's there, with its total.

ChatGPT — paging:
How many orders do I have? Show me the 20 most recent ones, then fetch the
following page with the cursor and show me those too — I want to see
orders 21 to 40.

ChatGPT — create:
I need to place an order: customer 1, on 2026-06-03, 2 × B-200. Save it and
then show me my latest orders with the total so I can verify it landed.
```

More prompts worth trying:

```text
Give me a sales summary by month for 2026, and tell me which month had the most
revenue. Then do the same by product, top 10.
```

```text
What were my five best customers by revenue?
```

---

## References

- Step README: [`README.md`](./README.md)
- Row-level security migration: [`db/migrations/0006_row_level_security.sql`](./db/migrations/0006_row_level_security.sql)
- Tenant helper: [`src/tenant.ts`](./src/tenant.ts) · tools: [`src/orders.ts`](./src/orders.ts) · [`src/sales.ts`](./src/sales.ts)
- The two checks: [`test/data-matrix.test.ts`](./test/data-matrix.test.ts) · [`test/query-check.test.ts`](./test/query-check.test.ts)
- Role checks: [`test/roles.test.ts`](./test/roles.test.ts) · second-company fixture: [`test/db/global-setup.ts`](./test/db/global-setup.ts)

---

## Reflection

_What I learned:_ I learned how row-level security makes the database the guard: a policy on every table plus one `forTenant` helper means a query that forgets its company filter returns nothing instead of another company's rows — and that the data matrix and the query check catch different bugs, so you need both.

_What was hard and how I got past it:_ The hardest part was the first live test: the tools came back with zero orders and I had to work out why. A new sign-up's company starts empty and row-level security fail-closes, so I looked up the company id in D1, ran the seed script, verified the counts in SQL, and re-tested — I got past it by checking the database instead of guessing at the tool.

_What I will learn next on my own:_ I want to learn how Hyperdrive's pool behaves under real production load and how row-level security composes with dedicated enterprise databases, which is where step 7's multi-tenancy takes the design next.
