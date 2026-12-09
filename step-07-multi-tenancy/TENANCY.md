# TENANCY.md — how this server keeps companies apart

Step 7's decision record: which isolation model each kind of customer gets, where the
tenant context comes from, and — at the end — the cross-tenant test results that prove
it. Book lessons 18.9–18.14, 19.7, 19.9, 19.11 and 19.12 are the theory; this file is
what Stockroom's server actually does.

---

## 1. The three isolation models, compared

All three keep two companies' rows apart. They differ in **what does the keeping**, and
that decides everything else: what stops a forgotten `WHERE` clause in the code — the
database itself, or a connection that must be pointed at the right place every single
time.

| | **1. Shared tables + row-level security** ("pool") | **2. A schema per company** ("bridge") | **3. A database (or Neon project) per company** ("silo") |
|---|---|---|---|
| **What it is** | One set of tables; every row carries `org_id`; a policy on every table filters by the transaction's `app.tenant_id` | One named set of tables (a schema) per company inside one database | A separate database per company, behind its own connection |
| **Isolation** | Enforced by the database on every query, *even when the code forgets its filter* (FORCE applies it to the table owner too) | Only as good as the connection being set to the right schema — one pooled connection that forgets to reset reads the last company's schema | Strongest: no shared surface at all between companies. A bug in one database cannot read another |
| **Cost per extra company** | A few rows | A set of tables (catalog grows) | A database with its own compute and its own Hyperdrive config; on Neon, scale-to-zero keeps an idle one nearly free, but the bill and the config count grow per company |
| **Migrations** | One migration, run once, for everyone | One migration run once *per schema* — N companies, N runs | One migration run once *per database* — needs a script (this step's `db:migrate:all`), or one enterprise DB drifts behind |
| **Noisy neighbours** | One company's heavy import slows everyone on the shared compute | Same: still one database, one catalog, one set of compute | None: each database scales (and sleeps) on its own |
| **Backups / PITR** | One restore window for everyone — restoring means rolling back all companies | Same shared fate | Per-company restore: point-in-time recovery on one company without touching the others |
| **Compliance** | Harder as you grow: auditors must trust the policy, and data residency is one table for all | Better (data lives apart by name) but still one database and one region | Easiest to write into a contract: "your data is in your own database, in your own region" |
| **Limits that bite** | Very large shared tables need tuning; the policy is one more thing to test | Thousands of schemas strain Postgres's catalog; Neon does not recommend it for SaaS | Connection limits, per-database config, and the migration fan-out above |

Sources: [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy) (which
models each architecture, and why Neon recommends project-per-tenant over
schema-per-tenant) and book lesson
[19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/).

## 2. The decision

> **Shared tables with row-level security for most companies; a dedicated Neon database
> for an "enterprise" tier.** The choice is made per company in the `tenants` table and
> hidden behind one tenant router — no tool ever knows which tier it is using.

Why, in the order the considerations come up:

1. **Stockroom's actual customers.** Many small distributors on a shared plan, plus one
   large retailer that *insists on its own database* (the step's Stockroom's ask). The
   book's operating rule fits exactly: *"start with shared tables and row-level
   security. Move a company out only for a reason you can write down"* — the retailer's
   requirement is that reason, written in its contract.
2. **The forgotten-filter test.** In model 1 the database itself refuses another
   company's rows, so a tool written tomorrow under pressure cannot leak (lessons 19.8
   and 19.12; step 6's data matrix proved it). Models 2 and 3 depend on the *connection*
   being right every time — which is exactly the thing a pooled connection can get wrong
   (lesson 19.9).
3. **Cost and migrations.** Most companies are small: one migration run serves them all.
   Only the enterprise database gets its own run, and only because a contract pays for
   it. A schema per company (model 2) was rejected: it adds per-company migration runs
   *without* giving the isolation or the per-company restore that model 3 gives, and
   Neon itself recommends against it.
4. **The tier can change.** Because the decision lives in data (`tenants.tier`), not in
   the code, a company that outgrows the shared tier (a noisy neighbour, a compliance
   clause) moves by copying its rows to its own database and flipping one row — the
   tools never notice.

**Alternatives considered and rejected:** a separate *deployment* of the Worker per
customer (simplest isolation, but every update ships many times and cost grows per
customer), and database-per-tenant for *everyone* (strong isolation, but N migration
runs, N Hyperdrive configs and a per-company bill for customers who don't need it).

## 3. Where the tenant comes from — and every place company data is touched

**The rule (lessons 18.10 and 18.12):** the company comes from the *verified token*
only — the user picks it when they connect, and the token speaks for that one company
for its whole life. **No tool, resource or prompt accepts an `org_id` or `user_id` as
input.** On *every* request the membership row is read fresh from the database, so a
removed member or a demoted admin loses access on the next call, not when the token
expires. A `switch_company` tool does not exist: switching means reconnecting, so the
company is re-chosen at connect time under a fresh session.

**The tenant context** is `{ orgId, userId, role, tier, binding }`, resolved once per
request by the tenant module (`src/identity.ts` + `src/tenant.ts`) and handed to every
handler — `binding` being the router's choice of database (`HYPERDRIVE` or
`HYPERDRIVE_ENTERPRISE`), which only `forTenant` ever reads. Here is the complete
inventory of where this server touches company data, and how each gets that context:

| Touchpoint | How it gets the tenant context |
|---|---|
| **Tools** (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`, `list_company_members`, plus this step's company tools) | Receive the context from the server factory; the DB path is `forTenant(ctx, …)` only; role-gated tools check `ctx.role` first and return a 403-style error for members |
| **Resources and prompts** | None exist in this step (removed in step 5), and the cross-tenant suite asserts that: `resources/list` and `prompts/list` return nothing, so there is no URI or prompt name for a client to guess. If any return later, they must take the context from the factory and scope by `ctx.orgId` |
| **Workers KV** (company settings cache) | Only through `tenantKey(ctx, …parts)` → `org:<orgId>:…`. A bare key like `settings` is forbidden by review and by test |
| **Durable Object names** (from step 11) | Only through `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>` (or `org:<orgId>` for company-wide state) |
| **Background work** — queue messages, Workflow runs, tasks, events (steps 12–15) | Every message carries the `TenantEnvelope { orgId, userId, requestId }`; the handler **re-checks the user's current membership and role** before each consequential action, because hours may have passed and rights may have changed (lesson 18.14) |
| **Logs and errors** | Carry `orgId` as a *field* for correlation, never rows or column values (lesson 19.10: errors and log lines must not carry data) |
| **Hyperdrive / the database connection** | The tenant router reads `tenants.tier` and picks the shared Hyperdrive binding or the enterprise one; the company is then set **for one transaction only** (`set_config(..., true)`), so a pooled connection returns to the pool cleared (lesson 19.9) |
| **The tenant catalog itself** (`tenants` table, `company_settings` table) | Same as any business table: `org_id` + row-level security; tools read their own row through `forTenant` |

**One company per transaction, twice over:** the *database* is chosen by the router
(shared vs dedicated), and the *company inside it* is set transaction-locally by
`forTenant`. A dedicated database still runs the same RLS policies — isolation is never
weaker for being alone, and the same migrations (with the same policies) apply to both
(this step's `db:migrate:all`).

## 4. Per-company settings and sign-in

- `company_settings` (currency, fiscal year start, sales threshold) lives in Neon with
  `org_id` and row-level security like every other business table, cached in Workers KV
  under `tenantKey(ctx, "settings")` = `org:<orgId>:settings` and **cleared on update**,
  so a company can never read another company's cached settings and never reads its own
  stale ones after a write.
- `list_my_companies` shows the user their companies and tells them to **reconnect** to
  work in another one; no tool changes the company a token speaks for.
- **Member management:** `invite_member` and `remove_member` are admin-only and go
  through Better Auth's organization plugin *database adapter inside the tenant
  context*, checking the caller's admin role themselves — the plugin's HTTP endpoints
  expect a signed-in browser session, not the connector's OAuth token.
- **Known limitation, written down as the step requires:** the server **sends no
  email**, so an invitation is accepted only on a signed-in page of the server, and only
  for a user **whose verified email matches the invitation**. There is no emailed magic
  link and no way to accept an invite for an address you cannot sign in with.
- **Per-company SSO:** not implemented in this step (the README marks it optional and
  this build skips it). When added, it links one company's OIDC provider to its
  organization so that company's staff land in it with the member role — the difference
  from step 4's SSO being that the provider belongs to *one company*, not to the server.

## 5. Cross-tenant test results

The suite: **`test/tenancy/cross-tenant.test.ts`, 20 tests**, run by `npm test` (part of
the full 147-test suite, all green). Two companies, rebuilt from the migrations on every
run — `xt_alpha` (shared tier: 2 orders in July, USD, customer id 1, sku `SKU-ALPHA`,
city Alphaville) and `xt_beta` (dedicated tier, its own database: 3 orders in August,
GBP, customer id 77, sku `SKU-BETA`, city Betaburg). Every value differs on purpose, so a
result that mentions "Betaburg", GBP or `2026-08` while acting as alpha names the leak.

| Attempt (company A trying to reach company B) | Result |
|---|---|
| Guessed order IDs | **Refused.** Alpha asked for beta's customer id 77 and sku `SKU-BETA` (both companies' orders share ids 1 and 2). Every answer held only alpha's rows — `2026-07-01`, "Alpha Retail Co" — never beta's `2026-08-01`, "Beta Wholesale Ltd" |
| Resource / note URIs | **No surface to aim at.** Step 5 removed the notes example, and with it every resource and prompt: `resources/list` and `prompts/list` return nothing (asserted both ways — empty list or unsupported method). The key space that did survive is covered by the KV row below |
| KV keys | **Refused.** `org:xt_alpha:settings` ≠ `org:xt_beta:settings`; beta's entry was poisoned with GBP in KV and alpha's read still returned USD from alpha's own row; alpha's write invalidated alpha's key only — beta's poisoned entry came back untouched |
| A tool with its `WHERE` clause removed (RLS must still block it) | **Blocked by the database.** `SELECT DISTINCT org_id FROM orders` as alpha with no filter returned only `xt_alpha` (2 rows), never the demo or victim companies; a connection that never sets the company returns **zero** rows — `current_setting(...)` is NULL and the policy matches nothing |
| Switching to a company the user doesn't belong to | **403 on the next call.** Alpha's user presenting beta's company (and the mirror: beta's owner presenting alpha's) refused by the fresh membership lookup — the token's claims never decide |
| Access after removal | **403 on the next call.** A member removed mid-session resolves to `403 … no longer a member …` on their very next identity resolution, same token or not |
| Every tool, as alpha (12 of 12) | **No answer contains beta's data.** `describe_schema` (design only), `answer_business_question`, `compare_designs` (alpha's 2/2 control, not beta's 3), `list_orders`, `get_sales_summary` (July only), `list_company_members`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member` (invitation lands in alpha's company), `remove_member` (beta's email refused as "No member of THIS company"), `create_order` |
| The router itself | **Two databases, verified physically.** Beta's tools return the enterprise branch's rows (3 orders, GBP) and alpha's the shared branch's (2 orders, USD); read through the *wrong* tier's binding each company finds **0** rows of its own; `create_order` as alpha grew alpha's database to 3 and left beta's at 3 with its August order 3 untouched |
| Planted-bug drill (does the suite catch a deliberately broken guard?) | **Caught: 6 of 20 failed, every failure an isolation assertion.** Planted in `src/db.ts`: the shared-tier connection opened as the table **owner** (BYPASSRLS) instead of `learn_mcp_connector`, i.e. row-level security silently not applying. The suite failed on: unfiltered counts (1340 ≠ 2), the no-tenant connection (1340 ≠ 0), `DISTINCT org_id` returning demo/victim/alpha, settings merging across companies (alpha read victim's **EUR** instead of USD), the settings read-back (0 ≠ 4321) and `create_order`'s post-write count. Reverted → **20/20 green** |

**Found while building the suite (development note):** the first draft of
`get_company_settings` read with `forTenant({ orgId })` — no binding — so an enterprise
company's settings came from the *shared* database and reported defaults. The suite's
"beta's settings are GBP" test named it; the fix passes the full scope
(`src/settings.ts`, `readSettingsFromDatabase(ctx)`). That is the point of the exercise:
the router's choice has to travel with the context, everywhere, or the isolation is only
as wide as the one call that forgot it.
