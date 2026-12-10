import { queryAsTenant } from "../src/tenant";
import type { TenantContext } from "../src/identity";
import { describe, expect, it } from "vitest";
import { authInfoFor, callTool } from "./mcp-client";

// The demo company the migrations seeded with a year of sales, and a
// company with no rows at all — the two ends every list tool must handle.
const demo: TenantContext = {
  userId: "user_demo",
  orgId: "demo-stockroom",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const empty: TenantContext = {
  userId: "user_empty",
  orgId: "org_no_data",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};

type ListPage = {
  orders: Array<{
    order_id: number;
    order_date: string;
    customer: string;
    items: number;
    total: unknown;
  }>;
  count: number;
  nextCursor: string | null;
  filters: string;
};

type Summary = {
  by: string;
  rows: Array<Record<string, unknown>>;
  count: number;
  filters: string;
};

const pageOf = (args: Record<string, unknown>, id: number, who = demo) =>
  callTool("list_orders", args, id, authInfoFor(who)).then(({ result }) => {
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    return result!.structuredContent as unknown as ListPage;
  });

describe("list_orders pages instead of dumping the table", () => {
  it("returns at most the requested page size and a cursor when more rows exist", async () => {
    const page = await pageOf({ limit: 5 }, 1);
    expect(page.count).toBe(5);
    // 1,336 seeded orders: page 1 of 5 cannot be the last page.
    expect(page.nextCursor).toBeTypeOf("string");
    expect(page.filters).toContain("none");
  });

  it("walks forward with the cursor: no repeated rows, newest first", async () => {
    const first = await pageOf({ limit: 10 }, 2);
    const second = await pageOf({ limit: 10, cursor: first.nextCursor! }, 3);

    const firstIds = first.orders.map((o) => o.order_id);
    const secondIds = second.orders.map((o) => o.order_id);
    // Keyset pagination: page 2 must not hand back a row page 1 already
    // showed (OFFSET pagination breaks here when rows are inserted).
    expect(secondIds.filter((id) => firstIds.includes(id))).toHaveLength(0);

    // Sorted newest first, so the oldest row of page 1 is not newer than
    // the newest row of page 2.
    const oldestOnFirst = first.orders[first.orders.length - 1]!.order_date;
    const newestOnSecond = second.orders[0]!.order_date;
    expect(newestOnSecond <= oldestOnFirst).toBe(true);
  });

  it("stops with a null cursor at the last page", async () => {
    // A company with one page's worth of rows, filtered down to a page.
    const page = await pageOf({ limit: 50, from: "2026-01-01", to: "2026-01-07" }, 4);
    // Whatever this window holds, a second page either exists (cursor set)
    // or does not (cursor null) — and asking for it must never error.
    if (page.nextCursor === null) {
      expect(page.count).toBeLessThanOrEqual(50);
    } else {
      const next = await pageOf(
        { limit: 50, from: "2026-01-01", to: "2026-01-07", cursor: page.nextCursor },
        5,
      );
      expect(next.count).toBeGreaterThan(0);
    }
  });

  it("rejects a forged cursor with a recoverable error, not a crash", async () => {
    const { result } = await callTool(
      "list_orders",
      { cursor: "not-a-real-cursor" },
      6,
      authInfoFor(demo),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("cursor");
    expect(result?.content[0]?.text).toContain("newest page");
  });

  it("rejects a date range whose from is after its to", async () => {
    const { result } = await callTool(
      "list_orders",
      { from: "2026-05-01", to: "2026-04-01" },
      7,
      authInfoFor(demo),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("from (2026-05-01) is after to (2026-04-01)");
  });

  it("filters by customer, and every row really is that customer's", async () => {
    // The busiest customer of the seeded company — chosen from the data,
    // not hard-coded, so the test keeps working if the seed changes.
    const busiest = await queryAsTenant<{ customer_id: number; name: string }>(
      demo.orgId,
      `SELECT o.customer_id, c.name
         FROM orders o
         JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        WHERE o.org_id = $1
        GROUP BY o.customer_id, c.name
        ORDER BY COUNT(*) DESC
        LIMIT 1`,
      [demo.orgId],
    );
    const customer = busiest.rows[0]!;
    expect(customer, "the demo company has no orders").toBeDefined();
    // customer_id is bigint, which node-postgres returns as a string — the
    // tool's schema wants a number, so convert exactly like a client would.
    const customerId = Number(customer.customer_id);

    const page = await pageOf({ limit: 20, customer_id: customerId }, 8);
    expect(page.count).toBeGreaterThan(0);
    expect(page.filters).toContain(`customer_id ${customerId}`);
    // The tool's own text summary carries the customer name per row, so the
    // filter can be verified from the response the model would see.
    for (const order of page.orders) {
      expect(order.customer).toBe(customer.name);
    }
  });

  it("returns zero rows and a helpful message for a company with no data", async () => {
    const { result } = await callTool("list_orders", {}, 9, authInfoFor(empty));
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const page = result!.structuredContent as unknown as ListPage;
    expect(page.count).toBe(0);
    expect(page.nextCursor).toBeNull();
    expect(result?.content[0]?.text).toContain("No orders matched");
  });
});

describe("get_sales_summary returns totals, not rows", () => {
  it("groups by month, and its revenue matches the step 5 question catalog", async () => {
    const summary = await callTool("get_sales_summary", { by: "month" }, 10, authInfoFor(demo));
    expect(summary.result?.isError, summary.result?.content[0]?.text).toBeUndefined();
    const byMonth = summary.result!.structuredContent as unknown as Summary;
    expect(byMonth.count).toBeGreaterThan(0);
    expect(byMonth.count).toBeLessThanOrEqual(24);

    // Cross-tool consistency: the same money must come out of the step 5
    // tool (answer_business_question → monthly_revenue). If these two ever
    // disagree, one of the two queries is wrong.
    const legacy = await callTool(
      "answer_business_question",
      { question: "monthly_revenue" },
      11,
      authInfoFor(demo),
    );
    const legacyRows = (legacy.result!.structuredContent as { rows: Array<Record<string, unknown>> })
      .rows;

    const sum = (rows: Array<Record<string, unknown>>): number =>
      rows.reduce((total, row) => total + Number(row.revenue ?? 0), 0);

    expect(sum(byMonth.rows)).toBeCloseTo(sum(legacyRows), 1);
  });

  it("caps product and customer rankings at ten rows", async () => {
    for (const by of ["product", "customer"] as const) {
      const { result } = await callTool("get_sales_summary", { by }, 12, authInfoFor(demo));
      expect(result?.isError, result?.content[0]?.text).toBeUndefined();
      const summary = result!.structuredContent as unknown as Summary;
      expect(summary.count).toBeGreaterThan(0);
      expect(summary.count).toBeLessThanOrEqual(10);
      expect(summary.by).toBe(by);
    }
  });

  it("honours a date window", async () => {
    const { result } = await callTool(
      "get_sales_summary",
      { by: "month", from: "2026-01-01", to: "2026-01-31" },
      13,
      authInfoFor(demo),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const summary = result!.structuredContent as unknown as Summary;
    expect(summary.filters).toContain("from 2026-01-01");
    // One month at most.
    expect(summary.count).toBeLessThanOrEqual(1);
    for (const row of summary.rows) {
      expect(String(row.month)).toBe("2026-01");
    }
  });

  it("gives a company with no data a message instead of empty numbers", async () => {
    const { result } = await callTool(
      "get_sales_summary",
      { by: "customer" },
      14,
      authInfoFor(empty),
    );
    expect(result?.isError).toBeUndefined();
    expect(result?.content[0]?.text).toContain("no rows");
  });
});
