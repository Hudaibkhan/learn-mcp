**Live MCP URL:** `https://learn-mcp-step-01.hudaib.workers.dev/mcp`

# Step 01 — Hello World: Notes

## What was built

A minimal remote MCP server for Stockroom on Cloudflare Workers:

- Served at `/mcp` with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`)
  and MCP SDK v2 (`@modelcontextprotocol/server`), created once at module scope with a
  factory that builds a fresh `McpServer` per request (no request state in module scope).
- Two tools: `greet` (required `name`) and `get_time` (optional IANA `timezone`,
  validated with `Intl`, recoverable `isError` on unknown zones).
- TypeScript 7 type-check only (`noEmit`); Wrangler bundles. `compatibility_date`
  2026-12-02, no `nodejs_compat` (on by default from 2026-08-04).

## Run locally

```bash
cd step-01-hello-world
npm install          # use --legacy-peer-deps if npm hits the arborist edgesOut crash
npm run dev          # http://127.0.0.1:8787  (use 127.0.0.1, not localhost)
```

Test with the MCP Inspector: `npx @modelcontextprotocol/inspector` →
Transport: Streamable HTTP → URL: `http://127.0.0.1:8787/mcp` → Connect.

## Test

```bash
npm run typecheck    # wrangler types && tsc
npm test             # Vitest in the Workers runtime (20 concurrent greet calls)
```

`test/stateless.test.ts` fires 20 concurrent `tools/call` requests with different
names through the real `worker.fetch()` and asserts each response echoes its own
name — proving the per-request factory keeps no shared state.

## Deploy

```bash
npx wrangler login   # once per machine
npm run deploy       # worker: learn-mcp-step-01
```

Requires an account-level workers.dev subdomain (registered once in the dashboard:
Workers & Pages → subdomain). Final URL: `https://learn-mcp-step-01.hudaib.workers.dev/mcp`.

## Connect in clients

Add as a custom connector / custom MCP server with the live URL above:

- claude.ai: Settings → Connectors → Add custom connector
- ChatGPT: Settings → Plugins → custom MCP server

Test prompt: "Use the greet tool to greet Hudaib, and then use the get_time tool
to tell me the current time in Asia/Karachi."

## Issues hit (and fixes)

- **npm arborist crash** (`Cannot read properties of null (reading 'edgesOut')`)
  while installing vitest → `npm install --legacy-peer-deps`.
- **`@cloudflare/vitest-pool-workers` is deprecated** → replaced with
  `@cloudflare/vitest-plugin@1.10.2` (`cloudflareTest()` Vite plugin API).
- **403 `Missing Host header` in tests** → direct `worker.fetch()` has no HTTP
  layer, so the test sets `host: 127.0.0.1` explicitly (DNS-rebinding protection).
- **`workers.dev` route was `enabled: false`** after the first failed deploy →
  fixed by re-running `wrangler deploy` (defaults to enabled).
- **DNS flapped while the account subdomain was changed** (`hudaib-learn-mcp-step-01`
  → `hudaib`); waited for A records before final live tests.
- **npm audit: 4 high-severity dev-only advisories** (`ws` via `miniflare`/`wrangler`,
  local dev server only — never bundled into the deployed Worker).

## Reflection

**Learned:** A remote MCP server must stay stateless: every request gets a fresh McpServer from the factory and the Worker keeps nothing in memory. If the server were built once at module level, the 20 concurrent greet calls in my test could have returned another caller's name — which is exactly what the test proves cannot happen.

**Hard:** The deploy would not go live — the first attempt failed because the account's workers.dev subdomain was not registered, then the Worker's route came up disabled and the DNS records kept flapping while the subdomain changed. I got past it by registering the subdomain, re-running the deploy to enable the route, and waiting for the A records before retesting — after which all five live tests passed.

**Next on my own:** Read book lesson 17.2 (How does the model pick the right tool?) before starting Step 02, so I understand why a tool's description decides which tool the model calls.
