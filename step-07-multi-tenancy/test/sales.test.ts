import { describe, expect, it } from "vitest";
import { queryAsTenant } from "../src/tenant";
import type { TenantContext } from "../src/identity";
import { authInfoFor, callTool } from "./mcp-client";

// The company the migrations seeded: a full year of orders (2026-01-01 to
// 2026-11-30, 4 a day), two planted mid-year events (a price rise and a
// rename) and the bundle cells that break first normal form.
const demo: TenantContext = {
  userId: "user_seeder",
  orgId: "demo-stockroom",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const auth = authInfoFor(demo);

async function ask(
  question: string,
  id: number,
): Promise<{ rows: Array<Record<string, unknown>>; text: string }> {
  const { result, error } = await callTool(
    "answer_business_question",
    { question },
    id,
    auth,
  );
  expect(error, JSON.stringify(error)).toBeUndefined();
  expect(result?.isError, result?.content[0]?.text).toBeUndefined();
  const structured = result?.structuredContent as {
    rows: Array<Record<string, unknown>>;
  };
  return { rows: structured.rows, text: result?.content[0]?.text ?? "" };
}

describe("describe_schema", () => {
  it("lists every table with its keys, including the flat spreadsheet", async () => {
    const { result, error } = await callTool("describe_schema", {}, 1, auth);
    expect(error).toBeUndefined();
    expect(result?.isError).toBeUndefined();
    const tables = (
      result?.structuredContent as {
        tables: Array<{ table: string; columns: string[]; keys: string[] }>;
      }
    ).tables;
    const names = tables.map((t) => t.table);

    // The five normalized tables plus the flat "before" picture.
    for (const expected of [
      "customers",
      "categories",
      "products",
      "orders",
      "order_items",
      "flat_sales",
    ]) {
      expect(names.some((n) => n.includes(expected)), expected).toBe(true);
    }

    // Every tenant rule the step teaches is visible in the catalog output:
    // org_id in the primary keys, org_id in the foreign keys.
    const customers = tables.find((t) => t.table === "customers")!;
    expect(customers.keys.join(" ")).toContain("PRIMARY KEY");
    expect(customers.columns.join(" ")).toContain("org_id");
    const orderItems = tables.find((t) => t.table === "order_items")!;
    const foreignKeys = orderItems.keys.filter((k) =>
      k.startsWith("FOREIGN"),
    );
    expect(foreignKeys).toHaveLength(2);
    for (const fk of foreignKeys) expect(fk).toContain("org_id");
  });

  it("returns no data rows — a schema has no customers in it", async () => {
    const { result } = await callTool("describe_schema", {}, 3, auth);
    // Structured content is keys-and-columns only: column definitions are
    // type strings ("name text NOT NULL"), never a customer or a product.
    const columns = (
      result?.structuredContent as {
        tables: Array<{ columns: string[] }>;
      }
    ).tables.flatMap((t) => t.columns);
    expect(columns.join("\n")).not.toContain("karachifoods");
    expect(columns.join("\n")).not.toContain("Chai Leaf");
  });
});

describe("answer_business_question", () => {
  it("answers monthly_revenue for eleven months, in order", async () => {
    const { rows } = await ask("monthly_revenue", 10);
    expect(rows.map((r) => r.month)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
    ]);
    for (const row of rows) expect(Number(row.revenue)).toBeGreaterThan(0);
  });

  it("keeps the old price on old orders (the copy on purpose)", async () => {
    // B-200 rose 600 → 680 on 2026-07-01. products.list_price shows the
    // CURRENT price; order_items.unit_price still holds what each line was
    // actually charged, so both numbers are true at once.
    const { rows } = await ask("price_changes", 11);
    const cola = rows.find((r) => r.sku === "B-200");
    expect(cola, "B-200 should have moved price").toBeDefined();
    expect(Number(cola!.lowest_price_charged)).toBe(600);
    expect(Number(cola!.highest_price_charged)).toBe(680);
    expect(Number(cola!.current_list_price)).toBe(680);
    // The control: a product whose price never moved must NOT appear.
    expect(rows.some((r) => r.sku === "A-100")).toBe(false);
  });

  it("totals revenue the flat sheet cannot: bundles included", async () => {
    const { rows } = await ask("monthly_revenue", 12);
    const revenue = rows.reduce((sum, r) => sum + Number(r.revenue), 0);
    // Sanity floor: 334 days × 4 orders × 1–3 lines at 150–680 rupees is
    // far above this. A dropped-bundle bug would still pass, so the real
    // bundle proof is compare_designs below.
    expect(revenue).toBeGreaterThan(1_000_000);
  });
});

describe("compare_designs", () => {
  it("shows the flat sheet LOSING bundle money, and says why", async () => {
    const { result, error } = await callTool(
      "compare_designs",
      { question: "monthly_revenue" },
      20,
      auth,
    );
    expect(error).toBeUndefined();
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const structured = result?.structuredContent as {
      totals: { flat: number; normalized: number; difference: number };
      anomaly: string;
    };
    // The flat sheet has no single unit_price on a bundle line, so its
    // SUM(unit_price * quantity) silently skips that money.
    expect(structured.totals.normalized).toBeGreaterThan(structured.totals.flat);
    expect(structured.totals.difference).toBeGreaterThan(0);
    expect(structured.anomaly.toLowerCase()).toContain("bundle");
  });

  it("agrees exactly on the control question both designs can answer", async () => {
    const { result, error } = await callTool(
      "compare_designs",
      { question: "order_count" },
      21,
      auth,
    );
    expect(error).toBeUndefined();
    expect(result?.isError).toBeUndefined();
    const totals = (result?.structuredContent as {
      totals: { flat: number; normalized: number; difference: number };
    }).totals;
    // order_id repeats on every flat line, so COUNT(DISTINCT order_id) is
    // right in BOTH designs: normalization changes nothing here.
    expect(totals.difference).toBe(0);
    expect(totals.flat).toBe(totals.normalized);
    expect(totals.flat).toBe(1336); // 334 days × 4 orders
  });
});

describe("the schema refuses what a spreadsheet allows", () => {
  it("rejects a line that packs a bundle AND a product into one row", async () => {
    await expect(
      queryAsTenant(
        "demo-stockroom",
        `INSERT INTO staging.flat_sales
           (org_id, order_id, line_no, order_date,
            customer_name, customer_email, customer_city,
            product_sku, product_name, category_name, unit_price, quantity,
            bundle)
         VALUES ('demo-stockroom', 999999, 1, DATE '2026-01-01',
                 'X', 'x@example.test', 'X',
                 'A-100', 'Chai Leaf 500g', 'Beverages', 450.00, 1,
                 'A-100:2,D-400:1')`,
      ),
    ).rejects.toThrow(/violates check constraint/i);
  });

  it("rejects a product with no category (NOT NULL, not a blank cell)", async () => {
    await expect(
      queryAsTenant(
        "demo-stockroom",
        `INSERT INTO products (org_id, sku, name, category_name, list_price)
         VALUES ('demo-stockroom', 'Z-999', 'Ghost Product', NULL, 100.00)`,
      ),
    ).rejects.toThrow(/null value|not-null/i);
  });

  it("rejects two rows with the same email in one company (the anomaly creeping back)", async () => {
    await expect(
      queryAsTenant(
        "demo-stockroom",
        `INSERT INTO customers (org_id, customer_id, name, email, city)
         VALUES ('demo-stockroom', 9999, 'Copy', 'orders@karachifoods.pk', 'Karachi')`,
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it("rejects a category from ANOTHER company (org_id in the foreign key)", async () => {
    await expect(
      queryAsTenant(
        "demo-stockroom",
        `INSERT INTO products (org_id, sku, name, category_name, list_price)
         VALUES ('demo-stockroom', 'Z-998', 'Cross Tenant', 'Not Our Category', 100.00)`,
      ),
    ).rejects.toThrow(/violates foreign key constraint/i);
  });
});
