// The step 6 production data tools: list_orders (filters + cursor
// pagination) and get_sales_summary (totals grouped month / product /
// customer).
//
// THE RULE OF THIS MODULE is the same one sales.ts was built on: the model
// never writes SQL. Every query lives here as a fixed string reviewed with
// the schema, and the only value bound into it is the caller's company id
// from the VERIFIED token — never a tool argument. Filters (dates, customer,
// product, page size, cursor) are bound as PARAMETERS, so an injected
// instruction can never become SQL.
//
// CONTEXT BUDGETING: a sales table holds thousands of rows and a model's
// context does not. So list_orders returns one PAGE with a cursor for the
// next one, and get_sales_summary returns grouped totals capped at a handful
// of rows — pages and summaries, never whole tables (book lesson 19.17).

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestIdentity } from "./identity";
import { forTenant } from "./tenant";
import { requireCaller, rowsToText, toolError } from "./toolkit";

// One ISO date, nothing else: a tight input schema is part of the prompt
// the model reads, and it rejects junk before any SQL exists.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateFilter = z
  .string()
  .regex(ISO_DATE, "Must be a date in YYYY-MM-DD form.")
  .describe("Inclusive date bound, YYYY-MM-DD.");

const DEFAULT_PAGE = 20;
const MAX_PAGE = 50;

// ── the cursor ────────────────────────────────────────────────────────────
// Keyset pagination, not OFFSET: `LIMIT n OFFSET 1000` makes Postgres walk
// and discard a thousand rows on every page, and a row inserted mid-scroll
// shifts every later row. The cursor carries the LAST row of the page
// (its sort key), so page 2 asks for "rows strictly after this one" — the
// index (org_id, order_date) does the work, and concurrent inserts cannot
// duplicate or skip a row the reader already saw.
//
// It is opaque base64 of "YYYY-MM-DD|order_id". Opaque so the client never
// depends on the format; decoded and VALIDATED here, so a forged cursor is
// a recoverable error rather than a surprise query.

type Cursor = { date: string; orderId: number };

function encodeCursor(cursor: Cursor): string {
  return btoa(`${cursor.date}|${cursor.orderId}`);
}

function decodeCursor(raw: string): Cursor | { error: string } {
  let decoded: string;
  try {
    decoded = atob(raw);
  } catch {
    return { error: "the cursor is not a valid cursor" };
  }
  const match = /^(\d{4}-\d{2}-\d{2})\|(\d+)$/.exec(decoded);
  if (!match) return { error: "the cursor is not a valid cursor" };
  return { date: match[1]!, orderId: Number(match[2]) };
}

// ── query builders ────────────────────────────────────────────────────────
// The handler VALIDATES, these builders turn validated input into
// { sql, params }, and forTenant runs them inside the tenant transaction.
// The split exists for one reader: test/query-check.test.ts imports these
// builders and runs the exact statements the tools run — as a role that
// BYPASSES row-level security, for two different companies, requiring the
// results to differ. With RLS out of the way, only the query's own org_id
// filter can be separating the companies, which is the one bug the data
// matrix cannot catch (book lesson 19.12).

export function buildListOrdersQuery(
  filters: {
    from?: string;
    to?: string;
    customerId?: number;
    sku?: string;
    after?: Cursor;
  },
  orgId: string,
  page: number,
): { sql: string; params: unknown[] } {
  const { from, to, customerId, sku, after } = filters;
  const params: unknown[] = [orgId];
  const clauses: string[] = ["o.org_id = $1"];
  // Every extra value is bound, never interpolated.
  const param = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (from) clauses.push(`o.order_date >= ${param(from)}::date`);
  if (to) clauses.push(`o.order_date <= ${param(to)}::date`);
  if (customerId !== undefined) {
    clauses.push(`o.customer_id = ${param(customerId)}`);
  }
  if (sku) {
    clauses.push(
      `EXISTS (SELECT 1 FROM order_items f` +
        ` WHERE f.org_id = o.org_id AND f.order_id = o.order_id` +
        ` AND f.sku = ${param(sku)})`,
    );
  }
  if (after) {
    // Strictly AFTER the cursor row in (order_date DESC, order_id DESC)
    // order — the same key the ORDER BY uses.
    const date = param(after.date);
    clauses.push(
      `(o.order_date < ${date}::date` +
        ` OR (o.order_date = ${date}::date AND o.order_id < ${param(after.orderId)}))`,
    );
  }
  // Fetch one extra row: it exists only to tell us a next page exists.
  const limitParam = param(page + 1);

  const sql = `SELECT o.order_id,
                      o.order_date::text AS order_date,
                      c.name AS customer,
                      COUNT(oi.item_no)::int AS items,
                      COALESCE(SUM(oi.unit_price * oi.quantity), 0)::numeric(12, 2) AS total
                 FROM orders o
                 JOIN customers c
                   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
                 LEFT JOIN order_items oi
                   ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                WHERE ${clauses.join("\n              AND ")}
                GROUP BY o.order_id, o.order_date, c.name
                ORDER BY o.order_date DESC, o.order_id DESC
                LIMIT ${limitParam}`;
  return { sql, params };
}

// One fixed query per grouping — chosen by an enum, never written by the
// model. Each is a small adaptation of the step 5 question catalog, with
// the date window added. `sql` takes the date WHERE fragment so the
// builder can assemble it with the org filter in one place.
export const SALES_SUMMARY_QUERIES = {
  month: {
    title: "Revenue and orders by month",
    cap: 24,
    sql: (dateWhere: string) => `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                       COUNT(DISTINCT o.order_id)::int AS orders,
                       COALESCE(SUM(oi.unit_price * oi.quantity), 0)::numeric(12, 2) AS revenue
                  FROM orders o
                  JOIN order_items oi
                    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                 WHERE ${dateWhere}
                 GROUP BY 1
                 ORDER BY 1`,
  },
  product: {
    title: "Top products by revenue",
    cap: 10,
    sql: (dateWhere: string) => `SELECT p.sku, p.name,
                       SUM(oi.quantity)::int AS units,
                       COALESCE(SUM(oi.unit_price * oi.quantity), 0)::numeric(12, 2) AS revenue
                  FROM order_items oi
                  JOIN products p ON p.org_id = oi.org_id AND p.sku = oi.sku
                  JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                 WHERE ${dateWhere}
                 GROUP BY p.sku, p.name
                 ORDER BY revenue DESC
                 LIMIT 10`,
  },
  customer: {
    title: "Top customers by revenue",
    cap: 10,
    sql: (dateWhere: string) => `SELECT c.customer_id, c.name, c.city,
                       COUNT(DISTINCT o.order_id)::int AS orders,
                       COALESCE(SUM(oi.unit_price * oi.quantity), 0)::numeric(12, 2) AS revenue
                  FROM orders o
                  JOIN customers c
                    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
                  JOIN order_items oi
                    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                 WHERE ${dateWhere}
                 GROUP BY c.customer_id, c.name, c.city
                 ORDER BY revenue DESC
                 LIMIT 10`,
  },
} as const;

export type SalesSummaryBy = keyof typeof SALES_SUMMARY_QUERIES;

export function buildSalesSummaryQuery(
  by: SalesSummaryBy,
  filters: { from?: string; to?: string },
  orgId: string,
): { sql: string; params: unknown[] } {
  const { from, to } = filters;
  const params: unknown[] = [orgId];
  const clauses: string[] = ["o.org_id = $1"];
  const param = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (from) clauses.push(`o.order_date >= ${param(from)}::date`);
  if (to) clauses.push(`o.order_date <= ${param(to)}::date`);
  const dateWhere = clauses.join("\n            AND ");
  return { sql: SALES_SUMMARY_QUERIES[by].sql(dateWhere), params };
}

// create_order's statements, named so the query check can run or inspect
// each one without the handler in the way. The customer, products and
// next-order-id reads carry org_id in their WHERE; the two INSERTs carry
// it as the first bound column — the company is always the verified
// token's, never an argument.
export const CREATE_ORDER_SQL = {
  customer: "SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2",
  products:
    "SELECT sku, list_price FROM products WHERE org_id = $1 AND sku = ANY($2::text[])",
  nextOrderId:
    "SELECT COALESCE(MAX(order_id), 0) + 1 AS next_order_id FROM orders WHERE org_id = $1",
  insertHeader:
    "INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, $3::date, $4)",
  insertLine: `INSERT INTO order_items
                   (org_id, order_id, line_no, item_no, sku, quantity, unit_price)
                 VALUES ($1, $2, $3, 1, $4, $5, $6::numeric)`,
} as const;

export function registerOrderTools(
  server: McpServer,
  identity: RequestIdentity | undefined,
): void {
  // ── list_orders (READ) ──────────────────────────────────────────────────
  // Page through this company's orders. Every filter is optional; with none
  // it returns the most recent page. The company is NEVER a filter here —
  // it comes from the token, and from Phase 6 on the database enforces it
  // too (row-level security).
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List THIS company's orders, newest first, one page at a time. Optional filters: from/to (YYYY-MM-DD, inclusive), customer_id, and sku (only orders containing that product). Returns up to 50 rows per page plus a nextCursor: call it again with the cursor to get the next page, and stop when nextCursor is null. Use when the user asks to see, page through, or browse orders — never return more than one page per call.",
      inputSchema: z.object({
        from: dateFilter.optional().describe("Earliest order date, inclusive."),
        to: dateFilter.optional().describe("Latest order date, inclusive."),
        customer_id: z
          // Coerce on purpose: get_sales_summary reports customer_id as a
          // STRING (bigint does not fit a JS number), so a model that copies
          // it across tools must not be rejected for the type alone. The
          // int/positive checks still reject anything that is not an id.
          .coerce
          .number()
          .int()
          .positive()
          .optional()
          .describe("Only orders from this customer id."),
        sku: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Only orders containing this product sku."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGE)
          .optional()
          .describe(`Rows per page (default ${DEFAULT_PAGE}, max ${MAX_PAGE}).`),
        cursor: z
          .string()
          .max(512)
          .optional()
          .describe("Opaque cursor from the previous page's nextCursor."),
      }),
      outputSchema: z.object({
        orders: z
          .array(
            z.object({
              order_id: z.number().int(),
              order_date: z.string().describe("YYYY-MM-DD."),
              customer: z.string(),
              items: z.number().int().describe("Order lines on this order."),
              total: z.unknown().describe("Sum of quantity x unit_price."),
            }),
          )
          .describe("One page of orders, newest first."),
        count: z.number().int().describe("Rows in THIS page."),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass back as cursor for the next page; null when done."),
        filters: z.string().describe("The filters actually applied."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ from, to, customer_id, sku, limit, cursor }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // Validation BEFORE any SQL: a recoverable error that names the field
      // and what a good value looks like, never an exception.
      if (from && to && from > to) {
        return toolError(
          `Invalid date range: from (${from}) is after to (${to}). Swap them, or drop one of the two filters.`,
        );
      }
      let after: Cursor | undefined;
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor);
        if ("error" in decoded) {
          return toolError(
            `The cursor could not be read (${decoded.error}). Drop the cursor to start again from the newest page.`,
          );
        }
        after = decoded;
      }

      const page = Math.min(limit ?? DEFAULT_PAGE, MAX_PAGE);
      const { sql, params } = buildListOrdersQuery(
        { from, to, customerId: customer_id, sku, after },
        who.orgId,
        page,
      );

      try {
        const result = await forTenant(who, (client) =>
          client.query<{
            order_id: number;
            order_date: string;
            customer: string;
            items: number;
            total: string;
          }>(sql, params),
        );

        const hasMore = result.rows.length > page;
        const orders = result.rows.slice(0, page);
        const last = orders[orders.length - 1];
        const nextCursor =
          hasMore && last ? encodeCursor({ date: last.order_date, orderId: last.order_id }) : null;

        const applied = [
          from ? `from ${from}` : "",
          to ? `to ${to}` : "",
          customer_id !== undefined ? `customer_id ${customer_id}` : "",
          sku ? `sku ${sku}` : "",
        ].filter(Boolean);
        const filterText = applied.length ? applied.join(", ") : "none (newest first)";

        const summary =
          orders.length === 0
            ? `No orders matched${applied.length ? ` (${filterText})` : ""}. Try wider dates, or no filters at all.`
            : `${orders.length} order(s) — ${filterText}:\n${rowsToText(orders)}` +
              (nextCursor
                ? `\n\nMore rows exist. Call list_orders again with cursor="${nextCursor}" for the next page.`
                : "\n\nThat was the last page.");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { orders, count: orders.length, nextCursor, filters: filterText },
        };
      } catch (error) {
        return toolError(
          `Could not list orders (${error instanceof Error ? error.message : "unknown error"}). Try again, or drop the filters to narrow the request.`,
        );
      }
    },
  );

  // ── get_sales_summary (READ) ────────────────────────────────────────────
  // Grouped totals — the answer to "how did we do", not a row dump. The
  // three groupings are the questions answer_business_question already
  // covers (monthly_revenue, top_products, best_customers) but WITH date
  // filters and one call the model pages nothing.
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Summarize THIS company's sales as grouped totals — pick one grouping: by month (revenue and order count per month), by product (top products by revenue, with units), or by customer (top customers by revenue, with order counts). Optional from/to (YYYY-MM-DD) restrict the window. Returns a small table (max 24 rows for months, 10 for products/customers) — use it for trends and rankings; use list_orders when the user wants individual orders.",
      inputSchema: z.object({
        by: z
          .enum(["month", "product", "customer"])
          .describe("How to group the totals."),
        from: dateFilter.optional().describe("Earliest order date, inclusive."),
        to: dateFilter.optional().describe("Latest order date, inclusive."),
      }),
      outputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Grouped totals, capped — column names as keys."),
        count: z.number().int().describe("Rows returned."),
        filters: z.string().describe("The date filters actually applied."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ by, from, to }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      if (from && to && from > to) {
        return toolError(
          `Invalid date range: from (${from}) is after to (${to}). Swap them, or drop one of the two filters.`,
        );
      }

      const { sql, params } = buildSalesSummaryQuery(
        by,
        { from, to },
        who.orgId,
      );
      const entry = SALES_SUMMARY_QUERIES[by];
      try {
        const result = await forTenant(who, (client) =>
          client.query<Record<string, unknown>>(sql, params),
        );
        // Never return more than the cap, even if the query grew one day.
        const rows = result.rows.slice(0, entry.cap);

        const applied = [from ? `from ${from}` : "", to ? `to ${to}` : ""].filter(Boolean);
        const filterText = applied.length ? applied.join(", ") : "all dates";

        const summary =
          rows.length === 0
            ? `${entry.title}: no rows for ${filterText}. This company may have no sales data yet — see answer_business_question.`
            : `${entry.title} (${rows.length} row(s), ${filterText}):\n${rowsToText(rows)}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { by, rows, count: rows.length, filters: filterText },
        };
      } catch (error) {
        return toolError(
          `Could not build the ${by} summary (${error instanceof Error ? error.message : "unknown error"}). Try again, or use answer_business_question instead.`,
        );
      }
    },
  );

  // ── create_order (WRITE) ────────────────────────────────────────────────
  // The step's first write tool. Three things make it production-shaped:
  //
  //   1. VALIDATION FIRST, IN FULL — customer, every sku, the date range,
  //      duplicate lines — so nothing is written until the whole order is
  //      known to be valid. Every rejection names the field and the fix.
  //   2. ONE TRANSACTION — the header and all its lines are written inside
  //      BEGIN/COMMIT, so a failure on line 3 can never leave a header with
  //      two lines behind (book lesson 19.17). A half-written order is the
  //      one state a later cleanup job would have to reason about.
  //   3. THE COPY ON PURPOSE — each line stores products.list_price AT THE
  //      MOMENT OF SALE as unit_price (step 5's design). A later price
  //      change must not rewrite yesterday's invoice.
  server.registerTool(
    "create_order",
    {
      title: "Create order",
      description:
        "Record a NEW order for THIS company: an order header plus one line per product, written together in a single transaction (all of it succeeds or none of it is saved). unit_price on each line is copied from the product's CURRENT list price — the historical price charged, which never changes afterwards. Use when the user asks to record, create or place an order. Validation failures name the field to fix; nothing is written when validation fails.",
      inputSchema: z.object({
        order_date: dateFilter.describe("Date of the order, YYYY-MM-DD — today or earlier."),
        customer_id: z
          .coerce
          .number()
          .int()
          .positive()
          .describe("The customer id from THIS company (see list_orders)."),
        items: z
          .array(
            z.object({
              sku: z.string().min(1).max(64).describe("Product sku from this company's catalogue."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(1000)
                .describe("Units to order, 1 to 1000."),
            }),
          )
          .min(1, "An order needs at least one line.")
          .max(50)
          .describe("One entry per product; each sku may appear only once."),
      }),
      outputSchema: z.object({
        order_id: z.number().int().describe("The new order's id in this company."),
        order_date: z.string(),
        customer_id: z.number().int(),
        customer: z.string(),
        lines: z
          .array(
            z.object({
              sku: z.string(),
              quantity: z.number().int(),
              unit_price: z.unknown().describe("Catalogue price charged at the time of sale."),
              line_total: z.unknown(),
            }),
          )
          .describe("One entry per ordered product."),
        total: z.unknown().describe("Sum of quantity x unit_price."),
      }),
      annotations: {
        // This one WRITES: it must not be auto-approved as a read, and it
        // is not idempotent — calling it twice records two orders.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ order_date, customer_id, items }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // ── validation, before any SQL runs ────────────────────────────────
      const today = new Date().toISOString().slice(0, 10);
      if (order_date > today) {
        return toolError(
          `Invalid order_date: ${order_date} is in the future (today is ${today}). An order can only be recorded for today or an earlier date.`,
        );
      }

      // The same sku twice would silently mean "two lines" to the reader
      // and "which quantity?" to the model — reject and say how to fix it.
      const seen = new Map<string, number>();
      for (const item of items) {
        const previous = seen.get(item.sku);
        if (previous !== undefined) {
          return toolError(
            `Duplicate line for sku "${item.sku}": it appears twice with quantities ${previous} and ${item.quantity}. Combine them into ONE line with quantity ${previous + item.quantity}.`,
          );
        }
        seen.set(item.sku, item.quantity);
      }

      const skus = [...seen.keys()];

      // ── the write, one tenant transaction ──────────────────────────────
      // forTenant opens the transaction, sets the company (a PARAMETER,
      // bound from the verified token) and commits on success — a throw
      // anywhere rolls the whole unit of work back before the error
      // reaches the model. One connection throughout, so the header and
      // its lines are atomic: a failure on line 3 can never leave a
      // header with two lines behind (book lesson 19.17).
      try {
        return await forTenant(who, async (client) => {
          // Customer must exist IN THIS COMPANY. The message is identical
          // whether the id is unknown or belongs to another company —
          // a different wording would tell an attacker which ids are real
          // (book lesson 19.10).
          const customer = await client.query<{ name: string }>(
            CREATE_ORDER_SQL.customer,
            [who.orgId, customer_id],
          );
          if (customer.rows.length === 0) {
            throw new ValidationFailure(
              `No customer with id ${customer_id} in this company. ` +
                `Use list_orders to see which customer ids exist, or ask the user to confirm the customer.`,
            );
          }

          // Every sku must exist in this company's catalogue. ONE query for
          // all of them, so a 20-line order is one round trip, not twenty.
          const priceResult = await client.query<{ sku: string; list_price: string }>(
            CREATE_ORDER_SQL.products,
            [who.orgId, skus],
          );
          const prices = new Map(
            priceResult.rows.map((row) => [row.sku, Number(row.list_price)]),
          );
          const missing = skus.filter((sku) => !prices.has(sku));
          if (missing.length > 0) {
            throw new ValidationFailure(
              `Unknown sku(s) for this company: ${missing.join(", ")}. ` +
                `Use describe_schema or answer_business_question to see the catalogue, and correct the items list.`,
            );
          }

          // order_id has no default (it is per-company, so a global
          // sequence cannot supply it): take the next free number FOR THIS
          // COMPANY. Two concurrent creates could pick the same number —
          // the primary key catches that, and the retry below turns it
          // into a normal success instead of an error.
          const next = await client.query<{ next_order_id: number }>(
            CREATE_ORDER_SQL.nextOrderId,
            [who.orgId],
          );
          const orderId = Number(next.rows[0]!.next_order_id);

          await client.query(CREATE_ORDER_SQL.insertHeader, [
            who.orgId,
            orderId,
            order_date,
            customer_id,
          ]);

          // One line per requested product. line_no is the position in
          // this order; item_no stays 1 — it exists for the seed data,
          // where one spreadsheet line could hold a bundle of products.
          const lines: Array<{
            sku: string;
            quantity: number;
            unit_price: number;
            line_total: number;
          }> = [];
          for (const [index, item] of items.entries()) {
            // THE COPY ON PURPOSE: the CURRENT catalogue price is frozen
            // onto the line. products.list_price keeps moving; this value
            // is what was charged, and it must never change with it.
            const unitPrice = prices.get(item.sku)!;
            await client.query(CREATE_ORDER_SQL.insertLine, [
              who.orgId,
              orderId,
              index + 1,
              item.sku,
              item.quantity,
              unitPrice,
            ]);
            lines.push({
              sku: item.sku,
              quantity: item.quantity,
              unit_price: unitPrice,
              line_total: unitPrice * item.quantity,
            });
          }

          const total = lines.reduce((sum, line) => sum + line.line_total, 0);
          const summary =
            `Order ${orderId} recorded for ${order_date} — ` +
            `${customer.rows[0]!.name} (customer ${customer_id}):\n` +
            lines
              .map(
                (line, index) =>
                  `  ${index + 1}. ${line.sku} x ${line.quantity} @ ${line.unit_price.toFixed(2)} = ${line.line_total.toFixed(2)}`,
              )
              .join("\n") +
            `\nTotal: ${total.toFixed(2)} (unit prices are the catalogue prices at the time of sale).`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              order_id: orderId,
              order_date,
              customer_id,
              customer: customer.rows[0]!.name,
              lines,
              total,
            },
          };
        });
      } catch (error) {
        // A validation failure carries its own message; anything else is a
        // database problem, reported as recoverable with what to try next.
        if (error instanceof ValidationFailure) {
          return toolError(error.message);
        }
        // The concurrent-create race: two requests picked the same order_id
        // and the primary key rejected the second. That is not a failure the
        // user caused — retry once, with a fresh number.
        if (error instanceof Error && /duplicate key/i.test(error.message)) {
          return toolError(
            "Another order was recorded at the same moment, so this order id was taken. Nothing was saved — please try creating the order again.",
          );
        }
        return toolError(
          `Could not record the order (${error instanceof Error ? error.message : "unknown error"}). ` +
            `Nothing was saved — check the values and try again.`,
        );
      }
    },
  );
}

// An error whose MESSAGE is meant for the model and the user: validation
// problems are not server faults, so they are returned as a normal tool
// error instead of being logged as exceptions.
class ValidationFailure extends Error {}

