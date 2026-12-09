# Step 07 — NOTES

**Live server:** `https://learn-mcp-step-07.hudaib.workers.dev/mcp`

## What I built

The step-6 sales server, now multi-tenant by design. One deployment serves many
companies, and no company can reach another's data:

- **Tenant module** (`src/identity.ts`, `src/tenant.ts`): resolves
  `{ orgId, userId, role, tier, binding }` once per request from the verified
  token — never from tool input — and every tool, resource and prompt handler
  receives it. Membership is re-checked against the database on every call, so a
  removed or demoted user loses access on their next call.
- **Tenant router**: shared-tier companies go through the shared Hyperdrive
  config with row-level security; an enterprise company's `tenants` row routes
  its calls to its own Hyperdrive config and its own Neon branch
  (`step-07-enterprise`), with the same migrations applied to both. The same
  code serves both tiers — only the connection differs.
- **Tenant-scoped helpers**: `tenantKey()` for KV keys, `tenantObjectName()` for
  Durable Object names, `tenantEnvelope()` for later queue/Workflow/task
  messages, and `tenantCache` (settings cached under `org:<orgId>:settings`,
  cleared on update, stored with `metadata: { scope: "private" }`).
- **Company tools**: `list_my_companies` (no tool switches the company a token
  speaks for), `get_company_settings` / `update_company_settings` (admin-only
  write), and `invite_member` / `remove_member` (admin-only, through Better
  Auth's adapter inside the tenant context, with the browser accept page — the
  server sends no email, a limitation recorded in TENANCY.md §4).
- **Proof**: `test/tenancy/cross-tenant.test.ts` — two companies, one shared
  and one dedicated, 20 tests covering all 12 tools plus guessed IDs, KV keys,
  a query with its WHERE clause removed, company switching and access after
  removal. A planted-bug drill (shared connection opened as the table owner,
  bypassing RLS) made 6 of 20 tests fail; reverted, all 20 pass. Full suite:
  **147/147**, typecheck clean. Decision record and results: `TENANCY.md`.

## The choice I made

Shared tables with row-level security by default; a dedicated database (its own
Neon branch behind its own Hyperdrive config) only for the enterprise customer.
It keeps migrations and cost simple for every small tenant while giving the big
customer the isolation it demands — full comparison in TENANCY.md §1.

## How to run it

```bash
cd step-07-multi-tenancy
npm install
cp .dev.vars.example .dev.vars   # then fill in your own values
npm test                          # rebuilds BOTH disposable test branches, then runs the suite
npm run dev                       # local Worker at http://localhost:8787/mcp
npm run deploy                    # production (already deployed — URL above)
```

Production reaches Neon only through the two Hyperdrive bindings; the migration
scripts are the only thing that ever holds an owner connection string
(`.dev.vars`, git-ignored). Schema changes: `npm run db:migrate:all` applies
migrations to both the shared and the enterprise branch, so the second database
is never one migration behind.

## Client testing (Claude and ChatGPT)

Two users in two companies were set up on the deployed server and tested as
required by the README; screenshots are in `claude.png` and `chatgpt.png`:

- each user listed only their own orders (demo data for the shared company, a
  separate customer and orders 9001–9003 for the dedicated one);
- an admin changed company settings successfully; the same change as a plain
  member was refused;
- asking for the other company's order by ID was refused (it exists only in
  the other database);
- one user belonging to two companies picked each in turn via Better Auth's
  `set-active` endpoint plus a connector reconnect — every reconnect landed on
  the picked company with no redirect loop.

To confirm which database a company's queries reached, run this in the Neon
console on **each** branch (`step-07` and `step-07-enterprise`):

```sql
SELECT org_id, count(*) FROM orders GROUP BY org_id ORDER BY 1;
```

Each branch lists only its own tier's companies — a cross-company row there
would mean the router failed.

## Reflection

- **What I learned:** Multi-tenancy is an architecture decision, not a WHERE
  clause: one tenant context resolved from the verified token flows through
  every helper — KV keys, database routing, member checks — and row-level
  security is the database's own last line of defense behind the code. An
  enterprise customer is just a different routing decision (their own
  Hyperdrive config → their own Neon branch), not different code.
- **What was hard and how I got past it:** Proving isolation instead of
  trusting it: building the cross-tenant suite for two companies on two
  databases, then the planted-bug drill where I broke the shared-tier
  connection on purpose and watched 6 of 20 tests fail — that proved the suite
  really catches leaks. Along the way it exposed a real bug (settings were read
  without the router's binding, so an enterprise company would have read the
  shared database), which I fixed by passing the full tenant scope everywhere.
- **What I will learn next on my own:** How the same tenant envelope carries
  into background work — Durable Objects, Queues and Workflows in the coming
  steps — plus the optional per-company SSO I skipped, so one company's own
  identity provider can sign its staff in.
