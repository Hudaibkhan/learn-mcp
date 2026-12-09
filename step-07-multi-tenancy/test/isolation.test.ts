import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TenantContext } from "../src/identity";
import { queryAsTenant } from "../src/tenant";
import { authInfoFor, callTool } from "./mcp-client";

// Two people, two companies — nothing shared but the databases they both
// point at, which is exactly what these tests check. The identities are
// injected the way index.ts's guard would attach them after verifying a
// token: userId and company from the token, role looked up per request.
const alice: TenantContext = {
  userId: "user_alice",
  orgId: "org_acme",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const bob: TenantContext = {
  userId: "user_bob",
  orgId: "org_globex",
  role: "member",
  tier: "shared",
  binding: "HYPERDRIVE",
};
// The company the migrations seeded with a year of sales rows in Neon.
const demo: TenantContext = {
  userId: "user_demo",
  orgId: "demo-stockroom",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
// A company with NO rows anywhere: everything it asks for must come back
// empty — the scoping happens in the WHERE clause, not in post-filtering.
const empty: TenantContext = {
  userId: "user_empty",
  orgId: "org_no_data",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};

describe("sales data never crosses the company line", () => {
  it("returns rows for the seeded company", async () => {
    const { result } = await callTool(
      "answer_business_question",
      { question: "best_customers" },
      1,
      authInfoFor(demo),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const rows = (result?.structuredContent as { rows: unknown[] }).rows;
    expect(rows.length).toBeGreaterThan(0);
  });

  it("returns ZERO rows for another company asking the same question", async () => {
    const { result } = await callTool(
      "answer_business_question",
      { question: "best_customers" },
      2,
      authInfoFor(empty),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const rows = (result?.structuredContent as { rows: unknown[] }).rows;
    // Not "filtered afterwards": org_no_data simply has no rows to return.
    expect(rows).toHaveLength(0);
    // And the tool says what to do about it instead of inventing numbers.
    expect(result?.content[0]?.text).toContain("no sales data");
  });

  it("refuses a line that points at ANOTHER company's product (org_id in the FK)", async () => {
    // The shape of the guarantee: order_items' foreign key is
    // (org_id, sku) → products (org_id, sku), so a row for org X can only
    // reference a product of org X. No application code checks this — the
    // schema itself makes the cross-company pointer uninsertable.
    await expect(
      queryAsTenant(
        "org_no_data",
        `INSERT INTO order_items
           (org_id, order_id, line_no, item_no, sku, quantity, unit_price)
         VALUES ('org_no_data', 1, 1, 1, 'A-100', 1, 450.00)`,
      ),
    ).rejects.toThrow(/violates foreign key constraint/i);
  });

  it("makes org_id part of the primary key: same ids, different company, both rows fit", async () => {
    // (org_id, order_id, line_no) — if org_id were NOT in the key, this
    // insert would collide with the demo company's order 1 and be rejected.
    await queryAsTenant(
      "org_no_data",
      `INSERT INTO staging.flat_sales
         (org_id, order_id, line_no, order_date,
          customer_name, customer_email, customer_city,
          product_sku, product_name, category_name, unit_price, quantity)
       VALUES ('org_no_data', 1, 1, DATE '2026-01-01',
               'Nobody', 'nobody@example.test', 'Nowhere',
               'A-100', 'Chai Leaf 500g', 'Beverages', 450.00, 1)`,
    );
    // The SAME key again — now it must fail, for this company only.
    await expect(
      queryAsTenant(
        "org_no_data",
        `INSERT INTO staging.flat_sales
           (org_id, order_id, line_no, order_date,
            customer_name, customer_email, customer_city,
            product_sku, product_name, category_name, unit_price, quantity)
         VALUES ('org_no_data', 1, 1, DATE '2026-01-01',
                 'Nobody', 'nobody@example.test', 'Nowhere',
                 'A-100', 'Chai Leaf 500g', 'Beverages', 450.00, 1)`,
      ),
    ).rejects.toThrow(/duplicate key/i);
  });
});

describe("the admin tool refuses non-admins", () => {
  it("gives a member a 403-style error", async () => {
    const { result } = await callTool(
      "list_company_members",
      {},
      1,
      authInfoFor(bob),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("403");
    expect(result?.content[0]?.text).toContain("member");
  });

  it("lets an owner through to their own company's list", async () => {
    // Seed the real rows the query joins: an owner is only an owner because
    // a membership row says so — the test proves the JOIN, not just an empty
    // array from an empty table.
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).bind(alice.userId, "Alice", "alice@acme.test", now, now),
      env.DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
      ).bind(alice.orgId, "Acme", "acme", now),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("member_seed", alice.orgId, alice.userId, "owner", now),
      // Bob belongs to a DIFFERENT company: his membership row must never
      // appear in Alice's list — the query is scoped by her orgId, not by
      // "return every member the database has".
      env.DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).bind(bob.userId, "Bob", "bob@globex.test", now, now),
      env.DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
      ).bind(bob.orgId, "Globex", "globex", now),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("member_seed_bob", bob.orgId, bob.userId, "member", now),
    ]);

    const { result } = await callTool(
      "list_company_members",
      {},
      2,
      authInfoFor(alice),
    );
    // No 403: the role gate passed and the query ran for HER company.
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const structured = result?.structuredContent as {
      members: Array<{ userId: string; email: string; role: string }>;
      count: number;
    };
    expect(structured.count).toBe(1);
    // Bob exists — just not in HER company.
    expect(structured.members.some((m) => m.userId === bob.userId)).toBe(false);
    expect(structured.members[0]?.userId).toBe(alice.userId);
    expect(structured.members[0]?.email).toBe("alice@acme.test");
    expect(structured.members[0]?.role).toBe("owner");
  });
});
