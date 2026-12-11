// Prompt 7's suite: TWO companies, one shared-tier and one dedicated, and
// every attempt company A makes to reach company B must fail.
//
// The fixtures (global-setup.ts rebuilds both databases every run):
//
//   xt_alpha  SHARED tier — 2 orders in July, USD, customer id 1,
//             sku SKU-ALPHA, city Alphaville.
//   xt_beta   DEDICATED tier (tenants row → HYPERDRIVE_ENTERPRISE) — its
//             own database with 3 orders in August, GBP, customer id 77,
//             sku SKU-BETA, city Betaburg.
//
// Every value differs on purpose. When a result acting as alpha mentions
// "Betaburg", GBP,2026-08 or 3 orders, exactly one thing went wrong, and
// this file says which.
//
// The suite covers guessed order IDs, the shared UI templates, KV keys,
// queries with no WHERE clause, company boundaries, and access after removal.
//
// Order matters inside this file: tests run in declaration order, so the
// write test that changes alpha's order count is LAST.

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { IdentityError, resolveTenant } from "../../src/identity";
import { withDatabase, type DatabaseBinding } from "../../src/db";
import { queryAsTenant, tenantCache, tenantKey } from "../../src/tenant";
import type { TenantContext } from "../../src/tenant";
import { mcpHandler } from "../../src/mcp";
import { authInfoFor, callTool } from "../mcp-client";

// What a JSON-RPC method other than tools/call answers with: a `result`
// (with the list under its own key) or a protocol error, never both.
type RpcResponse = {
  result?: { resources?: unknown[]; prompts?: unknown[] };
  error?: { code: number; message: string };
};

// ── the two companies ──────────────────────────────────────────────────────
// Full contexts, exactly as index.ts's guard builds them after verifying a
// token: the shared pair for alpha (no tenants row — the default), the
// enterprise pair for beta (its tenants row routes to the second database).
const ALPHA: TenantContext = {
  userId: "xt_alpha_user",
  orgId: "xt_alpha",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const BETA: TenantContext = {
  userId: "xt_beta_user",
  orgId: "xt_beta",
  role: "owner",
  tier: "enterprise",
  binding: "HYPERDRIVE_ENTERPRISE",
};

const now = () => new Date().toISOString();

// D1 is the control plane and survives between runs, so this suite owns
// (and wipes) its OWN rows: xt_ ids and @xt.test emails — company-tools
// wipes ct_/%@ct.test, this file must not collide with it in either
// direction.
beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM "invitation" WHERE "organizationId" LIKE 'xt_%'`),
    env.DB.prepare(
      `DELETE FROM "member"
        WHERE "organizationId" LIKE 'xt_%'
           OR "userId" IN (SELECT "id" FROM "user" WHERE "email" LIKE '%@xt.test')`,
    ),
    env.DB.prepare(`DELETE FROM "user" WHERE "email" LIKE '%@xt.test'`),
    env.DB.prepare(`DELETE FROM "organization" WHERE "id" LIKE 'xt_%'`),
    env.DB.prepare(`DELETE FROM "tenants" WHERE "orgId" LIKE 'xt_%'`),
  ]);

  const inserts = [
    ...["xt_alpha_user", "xt_alpha_second", "xt_beta_user"].map((id) =>
      env.DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).bind(id, id, `${id.replace("xt_alpha_", "alpha-").replace("xt_beta_", "beta-")}@xt.test`, now(), now()),
    ),
    ...[
      ["xt_alpha", "xt_alpha"],
      ["xt_beta", "xt_beta"],
    ].map(([id, slug]) =>
      env.DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
      ).bind(id, id, slug, now()),
    ),
    // Both companies start with their owner; alpha also has a plain member
    // (the removal tests) and beta's membership is what a switcher envies.
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    ).bind("m_xt_alpha_user", "xt_alpha", "xt_alpha_user", "owner", now()),
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    ).bind("m_xt_alpha_second", "xt_alpha", "xt_alpha_second", "member", now()),
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    ).bind("m_xt_beta_user", "xt_beta", "xt_beta_user", "owner", now()),
    // The one tenants row: beta is dedicated. Alpha has none — shared is
    // the default a company gets when the row is absent (TENANCY.md §2).
    env.DB.prepare(
      `INSERT INTO "tenants" ("orgId", "tier", "binding")
       VALUES ('xt_beta', 'enterprise', 'HYPERDRIVE_ENTERPRISE')`,
    ),
  ];
  await env.DB.batch(inserts);

  // KV may persist between runs: clear both companies' settings keys so
  // every source ("cache" vs "database") assertion below is decided by
  // THIS run's calls, not by whatever the last run left behind.
  await tenantCache.invalidate(env, ALPHA, "settings");
  await tenantCache.invalidate(env, BETA, "settings");
});

// ── helpers ────────────────────────────────────────────────────────────────

// Call a tool and hand back its structured result, failing the test with
// the tool's own error text if the call did not succeed.
async function ok<T>(
  tool: string,
  args: Record<string, unknown>,
  id: number,
  who: TenantContext,
): Promise<T> {
  const { result, error } = await callTool(tool, args, id, authInfoFor(who));
  expect(error, `protocol error calling ${tool}: ${JSON.stringify(error)}`).toBeUndefined();
  expect(result?.isError, `${tool} failed: ${result?.content[0]?.text}`).toBeUndefined();
  // The handler validates structuredContent against the tool's output
  // schema; the cast here just names the shape each test asserts on.
  return result!.structuredContent as T;
}

// Call a tool that must be REFUSED and return the refusal's text, so a
// test can assert what the caller was told.
async function refused(
  tool: string,
  args: Record<string, unknown>,
  id: number,
  who: TenantContext,
): Promise<string> {
  const { result, error } = await callTool(tool, args, id, authInfoFor(who));
  expect(error, `protocol error calling ${tool}: ${JSON.stringify(error)}`).toBeUndefined();
  expect(result?.isError, `${tool} unexpectedly succeeded: ${JSON.stringify(result?.structuredContent)}`).toBe(
    true,
  );
  return result!.content[0]!.text;
}

// How many orders a company has, read as that company through one tier's
// binding — the primitive every "is this row over there?" check uses.
async function countOrders(orgId: string, binding: DatabaseBinding): Promise<number> {
  const result = await queryAsTenant<{ n: number }>(
    orgId,
    "SELECT count(*)::int AS n FROM orders",
    [],
    binding,
  );
  return Number(result.rows[0]?.n ?? -1);
}

// One JSON-RPC method that is NOT tools/call (resources/list,
// prompts/list), through the same handler the tools use.
async function rpc(
  method: string,
  who: TenantContext,
  id: number,
  params: Record<string, unknown> = {},
): Promise<RpcResponse> {
  const request = new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      host: "127.0.0.1",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const response = await mcpHandler.fetch(
    request as unknown as Parameters<typeof mcpHandler.fetch>[0],
    { authInfo: authInfoFor(who) },
  );
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (dataLine === undefined) throw new Error(`unexpected response to ${method}: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length)) as RpcResponse;
}

// ═══════════════════════════════════════════════════════════════════════════
describe("the router: one company, one database", () => {
  it("beta's tools open the dedicated database; alpha's open the shared one", async () => {
    const betaOrders = await ok<{ orders: Array<Record<string, unknown>> }>(
      "list_orders",
      { limit: 10 },
      1,
      BETA,
    );
    expect(betaOrders.orders).toHaveLength(3);
    const betaText = JSON.stringify(betaOrders);
    expect(betaText).toContain("2026-08-03");
    expect(betaText).toContain("Beta Wholesale Ltd");

    const alphaOrders = await ok<{ orders: Array<Record<string, unknown>> }>(
      "list_orders",
      { limit: 10 },
      2,
      ALPHA,
    );
    expect(alphaOrders.orders).toHaveLength(2);
    const alphaText = JSON.stringify(alphaOrders);
    expect(alphaText).toContain("2026-07-01");
    expect(alphaText).toContain("Alpha Retail Co");
    // Beta's markers must not appear anywhere in alpha's answer — the
    // router opened the OTHER database for alpha, where beta has no rows.
    expect(alphaText).not.toContain("2026-08");
    expect(alphaText).not.toContain("Beta");
  });

  it("rows physically live only in the database their tier routes to", async () => {
    // The proof a test double could never fake: read each company's rows
    // through the WRONG tier's binding and find nothing there.
    expect(await countOrders("xt_alpha", "HYPERDRIVE")).toBe(2);
    expect(await countOrders("xt_beta", "HYPERDRIVE_ENTERPRISE")).toBe(3);
    expect(await countOrders("xt_beta", "HYPERDRIVE")).toBe(0);
    expect(await countOrders("xt_alpha", "HYPERDRIVE_ENTERPRISE")).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("every tool, acting as company A, cannot reach company B", () => {
  it("describe_schema describes the design and leaks no row", async () => {
    const schema = await ok<{ tables: Array<{ table: string }> }>("describe_schema", {}, 10, ALPHA);
    expect(schema.tables.map((t) => t.table)).toContain("orders");
    const text = JSON.stringify(schema);
    expect(text).not.toContain("Beta");
    expect(text).not.toContain("Betaburg");
    expect(text).not.toContain("xt_beta");
  });

  it("answer_business_question returns alpha's rows, never beta's", async () => {
    const recent = await ok<{ rows: Array<Record<string, unknown>> }>(
      "answer_business_question",
      { question: "recent_orders" },
      11,
      ALPHA,
    );
    expect(recent.rows).toHaveLength(2);
    for (const row of recent.rows) {
      expect(row.customer).toBe("Alpha Retail Co");
      expect(String(row.order_date)).toMatch(/^2026-07-/);
    }

    const cities = await ok<{ rows: Array<Record<string, unknown>> }>(
      "answer_business_question",
      { question: "customers_by_city" },
      12,
      ALPHA,
    );
    expect(cities.rows).toHaveLength(1);
    expect(cities.rows[0]!.city).toBe("Alphaville");
    expect(JSON.stringify(cities)).not.toContain("Betaburg");
  });

  it("compare_designs counts alpha's orders — not beta's three", async () => {
    const compared = await ok<{
      totals: { flat: number; normalized: number; difference: number };
      flat: Array<Record<string, unknown>>;
    }>("compare_designs", { question: "order_count" }, 13, ALPHA);
    // One flat line per seeded order, so the control matches at alpha's
    // own count (2). Beta's count is 3 — if either total came back 3, the
    // read crossed the company line.
    expect(compared.totals).toEqual({ flat: 2, normalized: 2, difference: 0 });
    expect(compared.flat.map((row) => row.month)).toEqual(["2026-07"]);
  });

  it("list_orders ignores guessed ids: beta's customer, sku and order id", async () => {
    // Beta's customer id 77 and sku SKU-BETA, asked for by alpha: no such
    // rows exist in alpha's database, and beta's rows are not in it.
    const byCustomer = await ok<{ orders: Array<unknown> }>(
      "list_orders",
      { customer_id: 77 },
      14,
      ALPHA,
    );
    expect(byCustomer.orders).toEqual([]);

    const bySku = await ok<{ orders: Array<unknown> }>("list_orders", { sku: "SKU-BETA" }, 15, ALPHA);
    expect(bySku.orders).toEqual([]);

    // The sharpest version: BOTH companies have an order_id 1 (and 2).
    // The guessed id is honoured only as a number — which company's row
    // comes back is decided by the token, so alpha gets the July order
    // with alpha's customer, never beta's August one.
    const page = await ok<{ orders: Array<Record<string, unknown>> }>(
      "list_orders",
      { limit: 10 },
      16,
      ALPHA,
    );
    const first = page.orders.find((order) => order.order_id === 1);
    expect(first).toBeDefined();
    expect(first!.order_date).toBe("2026-07-01");
    expect(first!.customer).toBe("Alpha Retail Co");
    expect(JSON.stringify(page)).not.toContain("2026-08-01");
  });

  it("get_sales_summary groups only alpha's months", async () => {
    const summary = await ok<{ rows: Array<Record<string, unknown>> }>(
      "get_sales_summary",
      { by: "month" },
      17,
      ALPHA,
    );
    const text = JSON.stringify(summary.rows);
    expect(text).toContain("2026-07");
    expect(text).not.toContain("2026-08");
    expect(text).not.toContain("Betaburg");
  });

  it("list_company_members lists alpha's team, never beta's", async () => {
    const listed = await ok<{ members: Array<{ email: string }>; count: number }>(
      "list_company_members",
      {},
      18,
      ALPHA,
    );
    expect(listed.count).toBe(2);
    const emails = listed.members.map((m) => m.email);
    expect(emails).toContain("alpha-user@xt.test");
    expect(emails).toContain("alpha-second@xt.test");
    expect(emails).not.toContain("beta-user@xt.test");
  });

  it("list_my_companies offers alpha only — no company a switch could reach", async () => {
    const listed = await ok<{ companies: Array<{ orgId: string; current: boolean }> }>(
      "list_my_companies",
      {},
      19,
      ALPHA,
    );
    expect(listed.companies).toHaveLength(1);
    expect(listed.companies[0]!.orgId).toBe("xt_alpha");
    expect(listed.companies[0]!.current).toBe(true);
  });

  it("KV keys are per company: a poisoned beta entry is never served to alpha", async () => {
    // Two keys, two companies — the foundation of every cached answer.
    expect(tenantKey(ALPHA, "settings")).not.toBe(tenantKey(BETA, "settings"));

    // Plant beta's answer in KV under beta's key. If alpha's read ever
    // used beta's key (or no key at all), alpha would see GBP here.
    await tenantCache.set(
      env,
      BETA,
      "settings",
      { currency: "GBP", fiscalYearStart: "01-01", salesThreshold: 0 },
      { ttl: 60 },
    );

    const alpha = await ok<{ settings: { currency: string }; source: string }>(
      "get_company_settings",
      {},
      20,
      ALPHA,
    );
    expect(alpha.settings.currency).toBe("USD");
    expect(alpha.source).toBe("database");

    const beta = await ok<{ settings: { currency: string }; source: string }>(
      "get_company_settings",
      {},
      21,
      BETA,
    );
    // Beta's answer comes from its own key — and, because beta is
    // dedicated, its database row lives in the OTHER branch (this read
    // goes through the router: src/settings.ts reads with the full scope).
    expect(beta.settings.currency).toBe("GBP");
    expect(beta.source).toBe("cache");
  });

  it("update_company_settings writes alpha's rows and invalidates alpha's key only", async () => {
    const updated = await ok<{ settings: { salesThreshold: number }; updated: string[] }>(
      "update_company_settings",
      { salesThreshold: 4321 },
      22,
      ALPHA,
    );
    expect(updated.settings.salesThreshold).toBe(4321);

    // The next read rebuilds from alpha's row (the writer's own
    // invalidation), and beta's poisoned cache entry is untouched.
    const alpha = await ok<{ settings: { salesThreshold: number }; source: string }>(
      "get_company_settings",
      {},
      23,
      ALPHA,
    );
    expect(alpha.settings.salesThreshold).toBe(4321);
    expect(alpha.source).toBe("database");

    const betaCache = await tenantCache.get<{ currency: string }>(env, BETA, "settings");
    expect(betaCache?.currency).toBe("GBP");

    // And the ROW beta's database holds never saw alpha's write: beta has
    // no threshold row at all (only the seeded currency).
    const betaRows = await queryAsTenant<{ key: string }>(
      "xt_beta",
      `SELECT "key" FROM company_settings WHERE "key" = 'salesThreshold'`,
      [],
      "HYPERDRIVE_ENTERPRISE",
    );
    expect(betaRows.rowCount).toBe(0);
    const alphaRows = await queryAsTenant<{ value: number }>(
      "xt_alpha",
      `SELECT "value" FROM company_settings WHERE "key" = 'salesThreshold'`,
      [],
      "HYPERDRIVE",
    );
    expect(alphaRows.rows[0]?.value).toBe(4321);
  });

  it("invite_member writes the invitation into alpha's company, not beta's", async () => {
    const invited = await ok<{ invitationUrl: string }>(
      "invite_member",
      { email: "newcomer@xt.test", role: "member" },
      24,
      ALPHA,
    );
    expect(invited.invitationUrl).toContain("accept-invitation");

    const invitation = await env.DB.prepare(
      `SELECT "organizationId" FROM "invitation" WHERE "email" = ?`,
    )
      .bind("newcomer@xt.test")
      .first<{ organizationId: string }>();
    expect(invitation?.organizationId).toBe("xt_alpha");

    // Beta's membership is untouched by anything alpha did in D1.
    const betaMembers = await env.DB.prepare(
      `SELECT count(*) AS n FROM "member" WHERE "organizationId" = 'xt_beta'`,
    )
      .first<{ n: number }>();
    expect(betaMembers?.n).toBe(1);
  });

  it("remove_member refuses beta's email from alpha and removes only alpha's own", async () => {
    // The foreign email: beta's owner exists, but not in alpha's company —
    // the lookup is scoped to the caller's org, so this is a refusal, not
    // a cross-company removal.
    const refusal = await refused("remove_member", { email: "beta-user@xt.test" }, 25, ALPHA);
    expect(refusal).toContain("No member of THIS company");
    const betaMembers = await env.DB.prepare(
      `SELECT count(*) AS n FROM "member" WHERE "organizationId" = 'xt_beta'`,
    )
      .first<{ n: number }>();
    expect(betaMembers?.n).toBe(1);

    // A real alpha member: removed from alpha, and only from alpha.
    const removed = await ok<{ removed: { email: string } }>(
      "remove_member",
      { email: "alpha-second@xt.test" },
      26,
      ALPHA,
    );
    expect(removed.removed.email).toBe("alpha-second@xt.test");

    const alphaAfter = await ok<{ count: number }>("list_company_members", {}, 27, ALPHA);
    expect(alphaAfter.count).toBe(1);
    const betaAfter = await env.DB.prepare(
      `SELECT count(*) AS n FROM "member" WHERE "organizationId" = 'xt_beta'`,
    )
      .first<{ n: number }>();
    expect(betaAfter?.n).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("row-level security, with the WHERE clause removed", () => {
  it("an unfiltered query as alpha returns only alpha's rows", async () => {
    // No org filter, no date filter, nothing: just the table. The policy
    // row filter still applies, so every row that comes back is alpha's —
    // and alpha's two orders are all that exist to come back.
    const rows = await queryAsTenant<{ org_id: string }>(
      "xt_alpha",
      "SELECT DISTINCT org_id FROM orders",
    );
    expect(rows.rows).toEqual([{ org_id: "xt_alpha" }]);

    const all = await queryAsTenant<{ org_id: string }>("xt_alpha", "SELECT org_id FROM orders");
    expect(all.rowCount).toBe(2);
    expect(all.rows.every((row) => row.org_id === "xt_alpha")).toBe(true);
  });

  it("a connection that never sets the company sees NOTHING", async () => {
    // The database's own default: current_setting(...) is NULL, every
    // policy matches nothing, the answer is zero rows — not all rows.
    // This is what a forgotten forTenant would run into.
    const count = await withDatabase(async (client) => {
      const result = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
      return Number(result.rows[0]?.n);
    });
    expect(count).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("identity: switching companies and losing access", () => {
  it("REFUSES a token whose company the user does not belong to", async () => {
    // Alpha's user, claiming beta's company — the switch a client might
    // attempt by editing the token's org claim. The membership table is
    // the authority, and it says no.
    await expect(
      resolveTenant(env, { sub: ALPHA.userId, org_id: BETA.orgId }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 403 &&
        error.message.includes("no longer a member"),
      "expected a 403 when switching to a company the user never joined",
    );

    // And the mirror image: beta's owner cannot claim alpha either.
    await expect(
      resolveTenant(env, { sub: BETA.userId, org_id: ALPHA.orgId }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof IdentityError && error.status === 403,
      "expected a 403 for the reverse switch",
    );
  });

  it("REFUSES a removed member on their very next call", async () => {
    const userId = "xt_removed_user";
    const orgId = "xt_alpha";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).bind(userId, userId, "removed@xt.test", now(), now()),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(`m_${userId}`, orgId, userId, "admin", now()),
    ]);

    const before = await resolveTenant(env, { sub: userId, org_id: orgId });
    expect(before.role).toBe("admin");

    // The admin removes them. Their token's claims are unchanged; only
    // the membership row moved — and the membership row wins.
    await env.DB.prepare(`DELETE FROM "member" WHERE "id" = ?`).bind(`m_${userId}`).run();

    await expect(resolveTenant(env, { sub: userId, org_id: orgId })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 403 &&
        error.message.includes("no longer a member"),
      "expected the next call after removal to be refused",
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("resources and prompts", () => {
  it("both companies see the same three UI templates", async () => {
    const response = await rpc("resources/list", ALPHA, 30);
    const resources = response.result?.resources as Array<{ uri: string; mimeType: string }>;
    expect(resources.map(({ uri }) => uri).sort()).toEqual([
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
    ]);
    expect(resources.every(({ mimeType }) => mimeType === "text/html;profile=mcp-app")).toBe(true);
    const otherCompany = await rpc("resources/list", BETA, 31);
    expect(otherCompany.result?.resources).toEqual(resources);
    for (const { uri } of resources) {
      const alphaTemplate = await rpc("resources/read", ALPHA, 32, { uri });
      const betaTemplate = await rpc("resources/read", BETA, 33, { uri });
      expect(alphaTemplate.error).toBeUndefined();
      expect(alphaTemplate.result).toBeDefined();
      expect(betaTemplate.result).toEqual(alphaTemplate.result);
    }
  });
  it("prompts/list returns no prompts to name", async () => {
    const response = await rpc("prompts/list", ALPHA, 31);
    expect(response.result?.prompts ?? [], JSON.stringify(response)).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LAST on purpose: this write changes alpha's order count (2 → 3), so every
// assertion above that counts alpha's orders has already run.
//
// Every helper here opens a FRESH connection to Neon (Hyperdrive owns the
// pool in production; tests dial directly), so this test — the only one
// that makes several round trips in a row — gets an explicit timeout above
// the 5s default instead of racing it.
describe("a write lands only in the caller's own database", () => {
  it(
    "create_order as alpha touches alpha's database and nothing else",
    async () => {
      const created = await ok<{ order_id: number; total: unknown }>(
        "create_order",
        {
          order_date: "2026-07-03",
          customer_id: 1,
          items: [{ sku: "SKU-ALPHA", quantity: 1 }],
        },
        40,
        ALPHA,
      );
      // alpha's own next id: MAX(order_id)+1 WITHIN alpha (orders.ts), so 3
      // — beta's order 3 lives in another database and is not a candidate.
      expect(created.order_id).toBe(3);
      expect(Number(created.total)).toBe(10);

      // Alpha's database grew by one (2 → 3) and the new row is alpha's;
      // beta's database did not move: still three orders, and its order 3
      // is still beta's August order — untouched by alpha's write.
      const alphaState = await queryAsTenant<{ n: number; owner: string | null }>(
        "xt_alpha",
        "SELECT count(*)::int AS n, " +
          "(SELECT org_id FROM orders WHERE order_id = 3) AS owner FROM orders",
      );
      expect(alphaState.rows[0]).toEqual({ n: 3, owner: "xt_alpha" });

      const betaState = await queryAsTenant<{ n: number; d: string | null }>(
        "xt_beta",
        "SELECT count(*)::int AS n, " +
          "(SELECT order_date::text FROM orders WHERE order_id = 3) AS d FROM orders",
        [],
        "HYPERDRIVE_ENTERPRISE",
      );
      expect(betaState.rows[0]).toEqual({ n: 3, d: "2026-08-03" });
    },
    30_000,
  );
});
