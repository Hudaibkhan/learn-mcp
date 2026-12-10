// The data matrix (book lesson 19.12): ONE company acting against EVERY
// table and EVERY tool, checking that row-level security (migration 0006)
// actually separates two real companies instead of being declared on.
//
// Two companies exist in the test database:
//   A = demo-stockroom  — seeded by the migrations (rich data)
//   V = victim-org      — seeded by test/db/global-setup.ts (small, foreign)
//
// Every table gets the same nine cells:
//   1. read as A          → only A's rows, at least one
//   2. read as V          → only V's rows, at least one
//   3. read with NO company set → ZERO rows (fail closed, never all rows)
//   4. INSERT V's row as A → refused by the policy's WITH CHECK
//   5. UPDATE with no WHERE as V → touches exactly V's rows (rowCount)
//   6. UPDATE aimed at A's rows as V → 0 rows (the USING clause)
//   7. DELETE A's rows as V → 0 rows, and A's rows are still there after
//   8. UPDATE moving V's row to a third company → refused by WITH CHECK
//      (target 'matrix-ghost' has no rows anywhere, so a pass could only
//      come from the policy letting a foreign org_id through)
//   9. V's row count unchanged after every attempt above
//
// Then the tools get the same treatment through real MCP calls: each tool
// called as A must show only A's world, each as V only V's, and the
// missing-customer error must be worded identically for "does not exist"
// and "belongs to another company" (book lesson 19.10).
//
// WHAT THIS CANNOT SEE (why test/query-check.test.ts exists): a query that
// forgot its org_id filter still returns only the caller's rows here,
// because the POLICY filters for it. The matrix catches broken policies
// and broken tenant wiring; the query check catches broken queries.

import { describe, expect, it, beforeAll } from "vitest";
import { query } from "../src/db";
import type { TenantContext } from "../src/identity";
import { queryAsTenant } from "../src/tenant";
import { authInfoFor, callTool } from "./mcp-client";

const A = "demo-stockroom";
const V = "victim-org";

// Each table's cells open several connections over the WAN link to Neon;
// declare a budget instead of racing the default 5s limit.
const TIMEOUT = 30_000;

type Row = Record<string, unknown>;

// Every table that carries org_id — the six business tables, the two
// policy tables (step 8) and the four staging tables. (schema_migrations
// has no company and is checked in test/roles.test.ts instead.)
const TABLES = [
  "public.categories",
  "public.company_settings",
  "public.customers",
  "public.order_items",
  "public.orders",
  "public.policy_documents",
  "public.policy_passages",
  "public.products",
  "staging.flat_sales",
  "staging.flat_sales_1nf",
  "staging.lines_2nf",
  "staging.orders_2nf",
] as const;

// Cell 4: a complete, valid row FOR COMPANY V, written while the
// transaction belongs to A. Every foreign key target exists for V and every
// column satisfies its constraints — so the ONLY thing that can reject the
// insert is the policy's WITH CHECK. (If any of these ever failed on a
// foreign-key error instead, the test below says so by failing on the
// expected message.)
function insertForeignRow(table: string, victimSku: string): { sql: string; params: unknown[] } {
  switch (table) {
    case "public.categories":
      return {
        sql: `INSERT INTO public.categories (org_id, name) VALUES ($1, 'Matrix Foreign Category')`,
        params: [V],
      };
    case "public.customers":
      return {
        sql: `INSERT INTO public.customers (org_id, customer_id, name, email, city)
              VALUES ($1, 98765432, 'Matrix Foreign', 'matrix-foreign@evil.test', 'Nowhere')`,
        params: [V],
      };
    case "public.products":
      return {
        sql: `INSERT INTO public.products (org_id, sku, name, category_name, list_price)
              VALUES ($1, 'MATRIX-FOREIGN-SKU', 'Matrix Foreign', 'Victim Category', 1.00)`,
        params: [V],
      };
    case "public.policy_documents":
      return {
        sql: `INSERT INTO public.policy_documents (org_id, document_id, title)
              VALUES ($1, 'matrix-foreign', 'Matrix Foreign')`,
        params: [V],
      };
    case "public.policy_passages":
      // The foreign key target (victim-org's own document, seeded by
      // global-setup) exists for V, so nothing but WITH CHECK can refuse
      // this row. The embedding is 1,024 zeros — a valid vector, so the
      // vector type never becomes the thing that fails.
      return {
        sql: `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
              VALUES ($1, 'test-rules', 99, 'Matrix foreign passage', $2::vector)`,
        params: [V, `[${new Array(1024).fill(0).join(",")}]`],
      };
    case "public.orders":
      return {
        sql: `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
              VALUES ($1, 98765432, DATE '2026-06-05', 1)`,
        params: [V],
      };
    case "public.order_items":
      return {
        sql: `INSERT INTO public.order_items
                (org_id, order_id, line_no, item_no, sku, quantity, unit_price)
              VALUES ($1, 1, 98, 1, $2, 1, 1.00)`,
        params: [V, victimSku],
      };
    case "staging.flat_sales":
      return {
        sql: `INSERT INTO staging.flat_sales
                (org_id, order_id, line_no, order_date, customer_name, customer_email,
                 customer_city, product_sku, product_name, category_name, unit_price, quantity)
              VALUES ($1, 98765432, 1, DATE '2026-06-05', 'Matrix Foreign',
                      'matrix-foreign@evil.test', 'Nowhere', $2, 'Matrix Foreign',
                      'Victim Category', 1.00, 1)`,
        params: [V, victimSku],
      };
    case "staging.flat_sales_1nf":
      return {
        sql: `INSERT INTO staging.flat_sales_1nf
                (org_id, order_id, line_no, item_no, order_date, customer_name,
                 customer_email, customer_city, product_sku, product_name,
                 category_name, unit_price, quantity)
              VALUES ($1, 98765432, 1, 1, DATE '2026-06-05', 'Matrix Foreign',
                      'matrix-foreign@evil.test', 'Nowhere', $2, 'Matrix Foreign',
                      'Victim Category', 1.00, 1)`,
        params: [V, victimSku],
      };
    case "staging.orders_2nf":
      return {
        sql: `INSERT INTO staging.orders_2nf
                (org_id, order_id, order_date, customer_name, customer_email, customer_city)
              VALUES ($1, 98765432, DATE '2026-06-05', 'Matrix Foreign',
                      'matrix-foreign@evil.test', 'Nowhere')`,
        params: [V],
      };
    case "staging.lines_2nf":
      return {
        sql: `INSERT INTO staging.lines_2nf
                (org_id, order_id, line_no, item_no, product_sku, product_name,
                 category_name, unit_price, quantity)
              VALUES ($1, 98765432, 1, 1, $2, 'Matrix Foreign',
                      'Victim Category', 1.00, 1)`,
        params: [V, victimSku],
      };
    case "public.company_settings":
      // A key victim-org does NOT already hold: a primary-key clash would
      // fail this cell for the wrong reason, and the assertion below is
      // specifically about the policy's WITH CHECK refusing the row.
      return {
        sql: `INSERT INTO public.company_settings (org_id, key, value)
              VALUES ($1, 'matrix-foreign', '{}')`,
        params: [V],
      };
    default:
      throw new Error(`no foreign-row fixture written for ${table} — add one`);
  }
}

// V's one product sku, read as V (the matrix never assumes a value the
// database did not give it).
let victimSku = "";

beforeAll(async () => {
  const products = await queryAsTenant<{ sku: string }>(V, "SELECT sku FROM products");
  expect(products.rows, "victim-org has no product — fixture missing").toHaveLength(1);
  victimSku = products.rows[0]!.sku;
}, TIMEOUT);

describe("the data matrix: one company against every table", () => {
  for (const table of TABLES) {
    it(
      `${table}: reads and writes never cross the company line`,
      async () => {
        // ── cells 1-3: what each connection SEES ────────────────────────
        const asA = await queryAsTenant<Row>(A, `SELECT * FROM ${table}`);
        expect(
          asA.rows.length,
          `${table}: demo-stockroom sees no rows — did the migrations seed?`,
        ).toBeGreaterThan(0);
        expect(
          new Set(asA.rows.map((row) => row.org_id)),
          `${table}: company A saw a row of another company`,
        ).toEqual(new Set([A]));

        const asV = await queryAsTenant<Row>(V, `SELECT * FROM ${table}`);
        expect(asV.rows.length, `${table}: victim-org sees no rows — fixture missing`).toBeGreaterThan(
          0,
        );
        expect(
          new Set(asV.rows.map((row) => row.org_id)),
          `${table}: company V saw a row of another company`,
        ).toEqual(new Set([V]));

        // No company set at all: current_setting(...) is NULL, every
        // policy matches nothing, the answer is the EMPTY table — never
        // the whole table. This is the cell that fails the day a policy
        // is written as `USING (true)`.
        const noCompany = await query<Row>(`SELECT * FROM ${table}`);
        expect(
          noCompany.rows,
          `${table}: a query with NO company set saw rows — the policy fails open`,
        ).toHaveLength(0);

        // ── cell 4: INSERT the other company's row as A ─────────────────
        const foreignInsert = insertForeignRow(table, victimSku);
        await expect(
          queryAsTenant(A, foreignInsert.sql, foreignInsert.params),
          `${table}: inserting another company's row was allowed — WITH CHECK is not working`,
        ).rejects.toThrow(/row-level security/i);

        // ── cell 5: UPDATE with no WHERE, as V ──────────────────────────
        // RLS scopes the UPDATE itself: exactly V's rows are touched, no
        // more. (org_id = org_id is deliberately a no-op write — the cell
        // measures the ROW COUNT, not a value change.)
        const scopedUpdate = await queryAsTenant(V, `UPDATE ${table} SET org_id = org_id`);
        expect(
          scopedUpdate.rowCount,
          `${table}: an unfiltered UPDATE touched ${scopedUpdate.rowCount} rows, ` +
            `but company V only owns ${asV.rows.length}`,
        ).toBe(asV.rows.length);

        // ── cell 6: UPDATE aimed at A's rows, as V ──────────────────────
        const foreignUpdate = await queryAsTenant(
          V,
          `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`,
          [A],
        );
        expect(
          foreignUpdate.rowCount,
          `${table}: an UPDATE reached ${foreignUpdate.rowCount} of another company's rows`,
        ).toBe(0);

        // ── cell 7: DELETE A's rows, as V ───────────────────────────────
        const foreignDelete = await queryAsTenant(V, `DELETE FROM ${table} WHERE org_id = $1`, [A]);
        expect(
          foreignDelete.rowCount,
          `${table}: a DELETE reached ${foreignDelete.rowCount} of another company's rows`,
        ).toBe(0);
        const stillA = await queryAsTenant(A, `SELECT * FROM ${table}`);
        expect(
          stillA.rows.length,
          `${table}: company A lost rows to a foreign DELETE`,
        ).toBe(asA.rows.length);

        // ── cell 8: move V's row to a third company, as V ───────────────
        // The new org_id ('matrix-ghost') matches no tenant, so only the
        // policy's WITH CHECK can refuse it — and no row with that org
        // exists anywhere, so no primary-key clash can mask the result.
        await expect(
          queryAsTenant(V, `UPDATE ${table} SET org_id = 'matrix-ghost' WHERE org_id = $1`, [V]),
          `${table}: a row was moved to another company — WITH CHECK is not working on UPDATE`,
        ).rejects.toThrow(/row-level security/i);

        // ── cell 9: V's rows survived every attempt ─────────────────────
        const finalV = await queryAsTenant<Row>(V, `SELECT * FROM ${table}`);
        expect(finalV.rows.length, `${table}: company V lost rows`).toBe(asV.rows.length);
        expect(
          new Set(finalV.rows.map((row) => row.org_id)),
          `${table}: a surviving row changed company`,
        ).toEqual(new Set([V]));
      },
      TIMEOUT,
    );
  }
});

describe("the data matrix: one company against every tool", () => {
  const asA: TenantContext = { userId: "matrix-a", orgId: A, role: "owner", tier: "shared", binding: "HYPERDRIVE" };
  const asV: TenantContext = { userId: "matrix-v", orgId: V, role: "owner", tier: "shared", binding: "HYPERDRIVE" };

  // A leak usually carries a foreign NAME with it: every row of V is
  // named "Victim …" somewhere (customer, product, category or city), so
  // /victim/i in A's output means a foreign row came through.
  const noVictimIn = (text: string, where: string) =>
    expect(text, `${where}: output contains another company's data`).not.toMatch(/victim/i);

  it(
    "list_orders pages each company's own orders only",
    async () => {
      const a = await callTool("list_orders", {}, 1, authInfoFor(asA));
      expect(a.result?.isError, a.result?.content[0]?.text).toBeUndefined();
      const aOrders = (a.result!.structuredContent as { orders: Row[] }).orders;
      expect(aOrders.length, "demo-stockroom has 1,336 orders but got an empty page").toBe(20);
      noVictimIn(JSON.stringify(aOrders), "list_orders as A");

      const v = await callTool("list_orders", {}, 2, authInfoFor(asV));
      expect(v.result?.isError, v.result?.content[0]?.text).toBeUndefined();
      const vOrders = (v.result!.structuredContent as { orders: Row[] }).orders;
      expect(vOrders, "victim-org's two orders did not both come back").toHaveLength(2);
      // Newest first, both from June — and the JOINED customer name proves
      // the rows really are V's, not just two id-shaped rows.
      expect(vOrders.map((order) => order.order_date)).toEqual(["2026-06-02", "2026-06-01"]);
      expect(JSON.stringify(vOrders)).toContain("Victim Customer");
    },
    TIMEOUT,
  );

  it(
    "get_sales_summary totals only the caller's company",
    async () => {
      // V has exactly two orders, both in June. A leak of demo rows into
      // this number would make June far larger than 2 — demo has orders
      // in June too.
      const v = await callTool("get_sales_summary", { by: "month" }, 3, authInfoFor(asV));
      expect(v.result?.isError, v.result?.content[0]?.text).toBeUndefined();
      const vRows = (v.result!.structuredContent as {
        rows: Array<{ month: string; orders: number }>;
      }).rows;
      const june = vRows.find((row) => row.month === "2026-06");
      expect(june, "victim-org has no June total").toBeDefined();
      expect(june!.orders, "victim-org's June total includes foreign orders").toBe(2);

      const a = await callTool("get_sales_summary", { by: "month" }, 4, authInfoFor(asA));
      expect(a.result?.isError, a.result?.content[0]?.text).toBeUndefined();
      const aRows = (a.result!.structuredContent as { rows: Row[] }).rows;
      expect(aRows.length, "demo-stockroom got no monthly totals").toBeGreaterThan(1);
      noVictimIn(JSON.stringify(aRows), "get_sales_summary as A");
    },
    TIMEOUT,
  );

  it(
    "answer_business_question answers for each company, never the other's",
    async () => {
      const a = await callTool(
        "answer_business_question",
        { question: "top_products" },
        5,
        authInfoFor(asA),
      );
      expect(a.result?.isError, a.result?.content[0]?.text).toBeUndefined();
      const aRows = (a.result!.structuredContent as { rows: Row[] }).rows;
      expect(aRows.length, "demo-stockroom got no products").toBeGreaterThan(0);
      noVictimIn(JSON.stringify(aRows), "answer_business_question as A");

      const v = await callTool(
        "answer_business_question",
        { question: "top_products" },
        6,
        authInfoFor(asV),
      );
      expect(v.result?.isError, v.result?.content[0]?.text).toBeUndefined();
      const vRows = (v.result!.structuredContent as { rows: Row[] }).rows;
      expect(vRows.length, "victim-org got no products").toBeGreaterThan(0);
      // V's own product is named "Victim …"; A's catalogue must not appear.
      expect(JSON.stringify(vRows), "victim-org sees demo products").toContain("Victim");
    },
    TIMEOUT,
  );

  it(
    "describe_schema shows the same schema to either company",
    async () => {
      const v = await callTool("describe_schema", {}, 7, authInfoFor(asV));
      expect(v.result?.isError, v.result?.content[0]?.text).toBeUndefined();
      const text = JSON.stringify(v.result!.structuredContent);
      // The schema is shared by design; the DATA behind it is not.
      expect(text).toContain("orders");
      expect(text).toContain("org_id");
    },
    TIMEOUT,
  );

  it(
    "create_order writes into the caller's company, and the missing-customer error names nothing foreign",
    async () => {
      // 999999 IS a real customer — of victim-org. Acting as A, the tool
      // must answer exactly as it would for an id that exists nowhere:
      // "No customer with id … in this company" (book lesson 19.10). Any
      // hint that the id exists elsewhere would confirm foreign ids.
      const missing = await callTool(
        "create_order",
        {
          order_date: "2026-06-05",
          customer_id: 999999,
          items: [{ sku: victimSku, quantity: 1 }],
        },
        8,
        authInfoFor(asA),
      );
      expect(missing.result?.isError).toBe(true);
      const text = missing.result!.content[0]!.text;
      expect(text).toContain("No customer with id 999999 in this company");
      expect(text, "the error hints at another company's data").not.toMatch(/victim/i);
      expect(text.toLowerCase()).not.toContain("other company");

      // Now V creates a real order with its own customer and product.
      const demoOrdersBefore = await queryAsTenant<Row>(A, "SELECT * FROM public.orders");
      const created = await callTool(
        "create_order",
        { order_date: "2026-06-03", customer_id: 1, items: [{ sku: victimSku, quantity: 1 }] },
        9,
        authInfoFor(asV),
      );
      expect(created.result?.isError, created.result?.content[0]?.text).toBeUndefined();

      // The new order landed in V's company — V has three, A has exactly
      // what it had before (the demo count other tests assert on).
      const vOrders = await queryAsTenant<Row>(V, "SELECT * FROM public.orders");
      expect(vOrders.rows.length, "the new order did not land in victim-org").toBe(3);
      const aOrders = await queryAsTenant<Row>(A, "SELECT * FROM public.orders");
      expect(
        aOrders.rows.length,
        "create_order as V changed another company's order count",
      ).toBe(demoOrdersBefore.rows.length);
      expect(new Set(aOrders.rows.map((row) => row.org_id))).toEqual(new Set([A]));
    },
    TIMEOUT,
  );
});
