https://learn-mcp-step-09.hudaib.workers.dev/mcp

# Step 09 — Generative UI with MCP Apps

## What I built

- `list_orders` shows a React orders table and asks the host for the next page using the server's cursor.
- `get_sales_summary` shows a React revenue chart by month, product, or customer.
- `open_order_form` displays a blank order form. Submitting it calls `create_order` through the host.

I used the standard MCP Apps SDK so the same widgets could run in Claude and ChatGPT. The Worker serves self-contained HTML bundles as `ui://` resources. The read tools also return a text summary.

## Tenant isolation

The server resolves the company from the verified sign-in token and rechecks membership for each call, including widget callbacks. The widget inputs carry no company ID. Neon row-level security enforces company boundaries, and the Step 09 Worker has its own D1, KV, and Hyperdrive bindings.

## How to run

From this step's folder, run `npm install`, then `npm run typecheck` and `npm run build`. Run `npm run dev` with local auth and Hyperdrive settings. To run `npm test`, use the two disposable Neon test branches described in [the environment example](.dev.vars.example). The suite rebuilds their schemas.

## Verification

- Full Workers test suite passed with 165 tests across 15 files, including cross-tenant checks. Typecheck and build passed.
- Read-only checks on the restored shared and enterprise databases returned zero orders without a tenant context or with an unrelated tenant context. Orders returned under the expected tenant context.
- [Claude](claude.png) shows the orders widget on page 3 and the new order form.
- [ChatGPT](chatgpt.png) shows the monthly revenue widget for September to November 2026. Its totals are 237,740.00, 244,360.00, and 236,150.00.

## Reflection

- **Learned** — I learned how an MCP tool links to a React widget and passes structured data to it.
- **Hard** — The orders view was empty at first. I checked which company I had signed in to and retested after it had demo data.
- **Next on my own** — I will use the [Step 10 readings](../step-10-skills-over-mcp/#learn-first) to learn how to serve shared and company-specific MCP skills without leaking them between companies.
