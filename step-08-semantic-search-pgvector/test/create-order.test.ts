import { forTenant, queryAsTenant } from "../src/tenant";
import type { TenantContext } from "../src/identity";
import { beforeAll, describe, expect, it } from "vitest";
import { authInfoFor, callTool } from "./mcp-client";

// create_order WRITES, so it gets its OWN company — created here, not by
// the migrations. Two reasons:
//
//   1. The demo company is a fixture other tests assert exact counts on
//      (compare_designs checks 1,336 seeded orders). A write test that
//      added a 1,337th order there would break an unrelated test — the
//      classic shared-fixture failure.
//   2. A company with exactly one customer and two known prices lets every
//      assertion below be arithmetic on known numbers instead of a
//      comparison against whatever the seed happens to hold.
//
// The rows are inserted once per run (beforeAll), through the same
// connection path the tools use.
const ORG = "test-create-order";
const customerName = "Write Test Customer";
const products = [
  { sku: "SKU-ALPHA", listPrice: 10.5 },
  { sku: "SKU-BETA", listPrice: 4.0 },
] as const;

const identity: TenantContext = {
  userId: "user_writes",
  orgId: ORG,
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};

const TODAY = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  // One transaction: either the whole fixture exists or the tests below
  // fail loudly on their first assertion. forTenant sets the company the
  // same way the tools do — under row-level security (migration 0006) an
  // INSERT whose org_id is not the transaction's company is refused by
  // the WITH CHECK clause, so the fixture must name its company too.
  await forTenant({ orgId: ORG }, async (client) => {
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, $2, $3, 'Testville')",
      [ORG, customerName, `${ORG}@example.test`],
    );
    // products.category_name is a foreign key into categories — a product
    // cannot exist without its company's category row first.
    await client.query(
      "INSERT INTO categories (org_id, name) VALUES ($1, 'Test Category')",
      [ORG],
    );
    for (const product of products) {
      await client.query(
        "INSERT INTO products (org_id, sku, name, category_name, list_price) VALUES ($1, $2, $3, 'Test Category', $4::numeric)",
        [ORG, product.sku, `Test product ${product.sku}`, product.listPrice],
      );
    }
  });
  // Safety: refuse to run these tests if the fixture did not land.
  const check = await queryAsTenant<{ n: number }>(
    ORG,
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1",
    [ORG],
  );
  expect(check.rows[0]!.n, "the write-test fixture did not load").toBe(2);
}, 60_000);

type CreatedOrder = {
  order_id: number;
  order_date: string;
  customer_id: number;
  customer: string;
  lines: Array<{ sku: string; quantity: number; unit_price: number; line_total: number }>;
  total: number;
};

async function orderCount(): Promise<number> {
  const result = await queryAsTenant<{ n: number }>(
    ORG,
    "SELECT count(*)::int AS n FROM orders WHERE org_id = $1",
    [ORG],
  );
  return result.rows[0]!.n;
}

// Each test opens several short-lived connections (every query is one),
// which over a WAN link to Neon can pass the default 5s limit — so these
// tests declare their own budget instead of racing it.
const TIMEOUT = 30_000;

describe("create_order writes a whole order or nothing", () => {
  it(
    "records the header and every line, freezing the current catalogue price",
    async () => {
      const before = await orderCount();
      const { result } = await callTool(
        "create_order",
        {
          order_date: TODAY,
          customer_id: 1,
          items: [
            { sku: products[0].sku, quantity: 2 },
            { sku: products[1].sku, quantity: 3 },
          ],
        },
        1,
        authInfoFor(identity),
      );
      expect(result?.isError, result?.content[0]?.text).toBeUndefined();
      const created = result!.structuredContent as unknown as CreatedOrder;

      // The header really is in the database — the tool's word is not enough.
      const header = await queryAsTenant<{ order_date: string; customer_id: string }>(
        ORG,
        "SELECT order_date::text AS order_date, customer_id FROM orders WHERE org_id = $1 AND order_id = $2",
        [ORG, created.order_id],
      );
      expect(header.rows).toHaveLength(1);
      expect(header.rows[0]!.order_date).toBe(TODAY);
      expect(Number(header.rows[0]!.customer_id)).toBe(1);

      // Every line, with THE COPY ON PURPOSE: unit_price equals the CURRENT
      // list price at the moment of the sale, not some later value.
      const lines = await queryAsTenant<{
        line_no: number;
        item_no: number;
        sku: string;
        quantity: number;
        unit_price: string;
      }>(
        ORG,
        `SELECT line_no, item_no, sku, quantity, unit_price::text AS unit_price
           FROM order_items
          WHERE org_id = $1 AND order_id = $2
          ORDER BY line_no`,
        [ORG, created.order_id],
      );
      expect(lines.rows).toHaveLength(2);
      expect(lines.rows[0]!.line_no).toBe(1);
      expect(lines.rows[1]!.line_no).toBe(2);
      // item_no stays 1: only the seed data's spreadsheet bundles need it.
      expect(lines.rows.every((line) => line.item_no === 1)).toBe(true);

      const priceBySku = new Map<string, number>(
        products.map((p): [string, number] => [p.sku, p.listPrice]),
      );
      for (const line of lines.rows) {
        expect(Number(line.unit_price)).toBe(priceBySku.get(line.sku));
      }

      // And the arithmetic the model is shown adds up: 2 x 10.50 + 3 x 4.00.
      const expectedTotal = 2 * products[0].listPrice + 3 * products[1].listPrice;
      expect(created.total).toBeCloseTo(expectedTotal, 2);
      expect(created.lines).toHaveLength(2);
      expect(created.customer).toBe(customerName);
      expect(await orderCount()).toBe(before + 1);
      expect(result?.content[0]?.text).toContain(`Order ${created.order_id} recorded`);
    },
    TIMEOUT,
  );

  it(
    "writes NOTHING when any line is invalid — no header without its lines",
    async () => {
      const before = await orderCount();

      // The SECOND line is bad, so if validation ran line by line during
      // the insert, a header plus one line would already be committed. It
      // must not be: validation happens first, and the write is one
      // transaction.
      const { result } = await callTool(
        "create_order",
        {
          order_date: TODAY,
          customer_id: 1,
          items: [
            { sku: products[0].sku, quantity: 1 },
            { sku: "SKU-DOES-NOT-EXIST", quantity: 1 },
          ],
        },
        2,
        authInfoFor(identity),
      );
      expect(result?.isError).toBe(true);
      expect(result?.content[0]?.text).toContain("Unknown sku");
      expect(result?.content[0]?.text).toContain("SKU-DOES-NOT-EXIST");
      expect(await orderCount()).toBe(before);
    },
    TIMEOUT,
  );

  it(
    "refuses a customer id this company does not have, without saying whether it exists elsewhere",
    async () => {
      const before = await orderCount();
      const { result } = await callTool(
        "create_order",
        {
          order_date: TODAY,
          customer_id: 987654321,
          items: [{ sku: products[0].sku, quantity: 1 }],
        },
        3,
        authInfoFor(identity),
      );
      expect(result?.isError).toBe(true);
      const text = result!.content[0]!.text;
      expect(text).toContain("No customer with id 987654321 in this company");
      // The wording must be identical for "does not exist" and "belongs to
      // another company" — see book lesson 19.10. Nothing here may hint at
      // any other company's data.
      expect(text.toLowerCase()).not.toContain("another company");
      expect(text.toLowerCase()).not.toContain("other company");
      expect(await orderCount()).toBe(before);
    },
    TIMEOUT,
  );

  it(
    "refuses a duplicated sku and says how to combine the lines",
    async () => {
      const before = await orderCount();
      const { result } = await callTool(
        "create_order",
        {
          order_date: TODAY,
          customer_id: 1,
          items: [
            { sku: products[0].sku, quantity: 2 },
            { sku: products[0].sku, quantity: 5 },
          ],
        },
        4,
        authInfoFor(identity),
      );
      expect(result?.isError).toBe(true);
      expect(result?.content[0]?.text).toContain("quantity 7");
      expect(await orderCount()).toBe(before);
    },
    TIMEOUT,
  );

  it(
    "refuses a future order date, naming today",
    async () => {
      const before = await orderCount();
      const { result } = await callTool(
        "create_order",
        {
          order_date: "2999-01-01",
          customer_id: 1,
          items: [{ sku: products[0].sku, quantity: 1 }],
        },
        5,
        authInfoFor(identity),
      );
      expect(result?.isError).toBe(true);
      expect(result?.content[0]?.text).toContain("in the future");
      expect(result?.content[0]?.text).toContain(TODAY);
      expect(await orderCount()).toBe(before);
    },
    TIMEOUT,
  );

  it(
    "rejects an order with no lines at the schema, before any SQL exists",
    async () => {
      const before = await orderCount();
      const { result } = await callTool(
        "create_order",
        { order_date: TODAY, customer_id: 1, items: [] },
        6,
        authInfoFor(identity),
      );
      expect(result?.isError).toBe(true);
      expect(await orderCount()).toBe(before);
    },
    TIMEOUT,
  );
});
