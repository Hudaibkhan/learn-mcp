// The three read-only sales tools: describe_schema,
// answer_business_question and compare_designs.
//
// THE RULE OF THIS MODULE: the model never writes SQL. Every query lives
// here as a fixed string that was reviewed with the schema, and the only
// parameter each one takes is the company id — which comes from the
// VERIFIED access token (RequestIdentity), never from tool input. A tool
// argument can therefore never point a query at another company's rows,
// and an injected instruction can never turn into SQL.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestIdentity } from "./identity";
import { forTenant } from "./tenant";
import { requireCaller, rowsToText, toolError } from "./toolkit";

// ── question catalog ─────────────────────────────────────────────────────
// answer_business_question: one enum value, one fixed query. Ten named
// questions cover what Stockroom's customers actually ask; every result is
// capped (10-12 rows) so the answer fits a model's context.
//
// Exported because test/query-check.test.ts runs each of these queries as
// a role that BYPASSES row-level security, for two companies, and requires
// the results to differ — only the query's own org_id filter can be doing
// the separating there (book lesson 19.12, "a check of the queries
// themselves").

const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "orders_by_month",
  "customers_by_city",
  "average_order_value",
  "recent_orders",
  "price_changes",
  "units_by_product",
] as const;

type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const QUESTIONS: Record<
  BusinessQuestion,
  { title: string; sql: string }
> = {
  monthly_revenue: {
    title: "Revenue and order count per month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                 SUM(oi.unit_price * oi.quantity)::numeric(12, 2) AS revenue,
                 COUNT(DISTINCT o.order_id) AS orders
            FROM order_items oi
            JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
           WHERE oi.org_id = $1
           GROUP BY 1
           ORDER BY 1`,
  },
  top_products: {
    title: "Top 10 products by revenue",
    sql: `SELECT p.sku, p.name,
                 SUM(oi.unit_price * oi.quantity)::numeric(12, 2) AS revenue,
                 SUM(oi.quantity) AS units
            FROM order_items oi
            JOIN products p ON p.org_id = oi.org_id AND p.sku = oi.sku
           WHERE oi.org_id = $1
           GROUP BY p.sku, p.name
           ORDER BY revenue DESC
           LIMIT 10`,
  },
  best_customers: {
    title: "Top 10 customers by revenue",
    sql: `SELECT c.name, c.city,
                 SUM(oi.unit_price * oi.quantity)::numeric(12, 2) AS revenue,
                 COUNT(DISTINCT o.order_id) AS orders
            FROM order_items oi
            JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
           WHERE oi.org_id = $1
           GROUP BY c.customer_id, c.name, c.city
           ORDER BY revenue DESC
           LIMIT 10`,
  },
  revenue_by_category: {
    title: "Revenue split by product category",
    sql: `SELECT p.category_name,
                 SUM(oi.unit_price * oi.quantity)::numeric(12, 2) AS revenue,
                 SUM(oi.quantity) AS units
            FROM order_items oi
            JOIN products p ON p.org_id = oi.org_id AND p.sku = oi.sku
           WHERE oi.org_id = $1
           GROUP BY p.category_name
           ORDER BY revenue DESC`,
  },
  orders_by_month: {
    title: "Order count per month",
    sql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
                 COUNT(*) AS orders
            FROM orders
           WHERE org_id = $1
           GROUP BY 1
           ORDER BY 1`,
  },
  customers_by_city: {
    title: "Customers and their orders, grouped by city",
    sql: `SELECT c.city,
                 COUNT(DISTINCT c.customer_id) AS customers,
                 COUNT(DISTINCT o.order_id) AS orders
            FROM customers c
            LEFT JOIN orders o
                   ON o.org_id = c.org_id AND o.customer_id = c.customer_id
           WHERE c.org_id = $1
           GROUP BY c.city
           ORDER BY orders DESC, c.city`,
  },
  average_order_value: {
    title: "Overall order count, revenue and average order value",
    sql: `SELECT COUNT(*) AS orders,
                 SUM(line_total)::numeric(12, 2) AS revenue,
                 ROUND(SUM(line_total) / COUNT(*), 2) AS average_order_value
            FROM (
              SELECT o.order_id, SUM(oi.unit_price * oi.quantity) AS line_total
                FROM orders o
                JOIN order_items oi
                  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.org_id = $1
               GROUP BY o.order_id
            ) order_totals`,
  },
  recent_orders: {
    title: "The 10 most recent orders with their totals",
    sql: `SELECT o.order_id, o.order_date::text AS order_date,
                 c.name AS customer,
                 SUM(oi.unit_price * oi.quantity)::numeric(12, 2) AS total
            FROM orders o
            JOIN customers c
              ON c.org_id = o.org_id AND c.customer_id = o.customer_id
            JOIN order_items oi
              ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1
           GROUP BY o.order_id, o.order_date, c.name
           ORDER BY o.order_date DESC, o.order_id DESC
           LIMIT 10`,
  },
  price_changes: {
    title: "Products whose price moved over the year (the copy on purpose)",
    sql: `SELECT p.sku, p.name,
                 p.list_price AS current_list_price,
                 MIN(oi.unit_price)::numeric(10, 2) AS lowest_price_charged,
                 MAX(oi.unit_price)::numeric(10, 2) AS highest_price_charged
            FROM products p
            JOIN order_items oi ON oi.org_id = p.org_id AND oi.sku = p.sku
           WHERE p.org_id = $1
           GROUP BY p.sku, p.name, p.list_price
          HAVING MIN(oi.unit_price) <> MAX(oi.unit_price)
           ORDER BY p.sku`,
  },
  units_by_product: {
    title: "Units sold per product, top 10",
    sql: `SELECT p.sku, p.name,
                 SUM(oi.quantity) AS units,
                 COUNT(*) AS order_lines
            FROM order_items oi
            JOIN products p ON p.org_id = oi.org_id AND p.sku = oi.sku
           WHERE oi.org_id = $1
           GROUP BY p.sku, p.name
           ORDER BY units DESC
           LIMIT 10`,
  },
};

// compare_designs: the same question asked of BOTH designs. Only questions
// that mean the same thing on a flat sheet and on normalized tables are
// offered; `order_count` is included as the CONTROL — a question the flat
// design CAN answer correctly, so the comparison shows the tool is honest.
const COMPARE_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "order_count",
] as const;

type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

type CompareEntry = {
  title: string;
  flatSql: string;
  normalizedSql: string;
  // The column both sides' totals are summed from, so the tool can show a
  // single difference instead of making the model eyeball two tables.
  totalColumn: string;
  anomaly: string;
};

export const COMPARE: Record<CompareQuestion, CompareEntry> = {
  monthly_revenue: {
    title: "Revenue per month",
    flatSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
                     SUM(unit_price * quantity)::numeric(12, 2) AS revenue
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY 1
               ORDER BY 1`,
    normalizedSql: QUESTIONS.monthly_revenue.sql,
    totalColumn: "revenue",
    anomaly:
      "Bundle lines pack several products into one cell with no single unit_price, so the flat sheet's total silently drops that money. The normalized design splits the bundle into order_items rows and keeps every rupee.",
  },
  top_products: {
    title: "Top products by revenue",
    flatSql: `SELECT product_name AS name,
                     SUM(unit_price * quantity)::numeric(12, 2) AS revenue
                FROM staging.flat_sales
               WHERE org_id = $1 AND product_name IS NOT NULL
               GROUP BY product_name
               ORDER BY revenue DESC
               LIMIT 10`,
    normalizedSql: `SELECT p.name,
                     SUM(oi.unit_price * oi.quantity)::numeric(12, 2) AS revenue
                FROM order_items oi
                JOIN products p ON p.org_id = oi.org_id AND p.sku = oi.sku
               WHERE oi.org_id = $1
               GROUP BY p.name
               ORDER BY revenue DESC
               LIMIT 10`,
    totalColumn: "revenue",
    anomaly:
      "The flat sheet repeats the product's name on every line: C-300 was renamed mid-year, so it shows up as TWO products with split revenue. products keeps one row per sku, so the name is true once.",
  },
  best_customers: {
    title: "Top customers by revenue",
    flatSql: `SELECT customer_name AS name,
                     customer_city AS city,
                     SUM(unit_price * quantity)::numeric(12, 2) AS revenue
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY customer_name, customer_city
               ORDER BY revenue DESC
               LIMIT 10`,
    normalizedSql: QUESTIONS.best_customers.sql,
    totalColumn: "revenue",
    anomaly:
      "Two flat-sheet problems show up here: bundle lines drop out of the total, and the customer's city is repeated on every line — one half-updated move would split a single customer into two rows (see the update anomaly in NOTES.md).",
  },
  order_count: {
    title: "Order count per month — the control",
    flatSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
                     COUNT(DISTINCT order_id) AS orders
                FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY 1
               ORDER BY 1`,
    normalizedSql: QUESTIONS.orders_by_month.sql,
    totalColumn: "orders",
    anomaly:
      "No difference: order_id repeats on every line, so the flat sheet CAN count orders. This is the control case — normalization does not change answers the old design could already get right.",
  },
};

// ── result shaping ───────────────────────────────────────────────────────
// `display` and `rowsToText` now live in toolkit.ts, because the step's new
// list and summary tools format results the same way — one header line, one
// line per row, no prose the model already knows.

const NO_DATA =
  "This company has no sales data yet. Tell the user to run the seed script on the server (npm run db:seed -- --org <their-company-id>) — you cannot run it yourself.";

// ── the tools ────────────────────────────────────────────────────────────
export function registerSalesTools(
  server: McpServer,
  identity: RequestIdentity | undefined,
): void {
  // ── describe_schema (READ) ─────────────────────────────────────────────
  // Two fixed catalog queries — no parameters at all, because a schema has
  // no owner: it describes the design every company's rows live in. Returns
  // columns and keys only, never sample rows (book lesson 17.2: a shaped,
  // minimal result keeps the model's answers sharp).
  server.registerTool(
    "describe_schema",
    {
      title: "Describe schema",
      description:
        "Describe the sales database design: every table with its columns, primary keys, foreign keys and checks — no data rows. Use this FIRST when the user asks how the sales data is structured, what tables exist, how tables relate, what the primary/foreign keys are, or to explain first/second/third normal form using the real schema. Read-only; returns nothing about any customer or order.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z
          .array(
            z.object({
              table: z.string().describe("Schema-qualified table name."),
              columns: z
                .array(z.string())
                .describe('One per column: "name type NOT NULL".'),
              keys: z
                .array(z.string())
                .describe("Primary key, foreign key, unique and check definitions."),
            }),
          )
          .describe("One entry per table."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        // Catalog reads have no rows to leak, but the tool still goes
        // through forTenant like every other one: one rule, no exceptions
        // to remember (and the transaction keeps the two reads consistent
        // with each other).
        const { columns, keys } = await forTenant(who, async (client) => {
          const columns = await client.query<{
            table_name: string;
            column_def: string;
          }>(
            `SELECT c.relname AS table_name,
                    a.attname || ' ' || format_type(a.atttypid, a.atttypmod) ||
                    CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END AS column_def
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_attribute a
                 ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
              WHERE c.relkind = 'r'
                AND n.nspname IN ('public', 'staging')
                AND c.relname <> 'schema_migrations'
              ORDER BY c.relname, a.attnum`,
          );

          const keys = await client.query<{ table_name: string; definition: string }>(
            `SELECT c.relname AS table_name, pg_get_constraintdef(con.oid) AS definition
               FROM pg_constraint con
               JOIN pg_class c ON c.oid = con.conrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname IN ('public', 'staging')
                AND c.relname <> 'schema_migrations'
              ORDER BY c.relname,
                       CASE con.contype WHEN 'p' THEN 0 WHEN 'f' THEN 1
                                         WHEN 'u' THEN 2 ELSE 3 END,
                       con.conname`,
          );

          return { columns, keys };
        });

        // Merge the two catalog reads into one small, shaped result.
        const tables = new Map<
          string,
          { table: string; columns: string[]; keys: string[] }
        >();
        for (const row of columns.rows) {
          const entry = tables.get(row.table_name) ?? {
            table: row.table_name,
            columns: [],
            keys: [],
          };
          entry.columns.push(row.column_def);
          tables.set(row.table_name, entry);
        }
        for (const row of keys.rows) {
          const entry = tables.get(row.table_name);
          if (entry) entry.keys.push(row.definition);
        }

        const list = [...tables.values()];
        const summary = list.length
          ? `${list.length} tables:\n\n${list
              .map(
                (t) =>
                  `${t.table}\n  columns: ${t.columns.join(", ")}\n  keys: ${t.keys.join("; ") || "(none)"}`,
              )
              .join("\n")}`
          : "No tables found — the migrations have not been applied to this database.";

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { tables: list },
        };
      } catch (error) {
        return toolError(
          `Could not describe the schema (${error instanceof Error ? error.message : "unknown error"}). The database may be briefly unavailable — try again.`,
        );
      }
    },
  );

  // ── answer_business_question (READ) ────────────────────────────────────
  // One enum value in, one reviewed query out. The ONLY parameter is the
  // caller's company id from the verified token — the model picks WHICH
  // question, never WHAT SQL and never WHOSE rows.
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer business question",
      description:
        "Answer a business question about THIS company's sales with a fixed, pre-written query. Pick the enum value that matches: monthly_revenue (revenue/orders by month), top_products, best_customers, revenue_by_category, orders_by_month, customers_by_city, average_order_value, recent_orders, price_changes (products whose price moved — the price kept on purpose), units_by_product. Use when the user asks who bought most, what sold best, how revenue trended, and similar sales questions. It never runs arbitrary SQL; for questions outside this list, say which ones exist instead of guessing.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe("Which named question to answer. One of the ten listed in the description."),
      }),
      outputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Capped result rows (max 12), column names as keys."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        const entry = QUESTIONS[question];
        // The company id is NOT user input — it is the verified caller's,
        // bound as a parameter inside the tenant transaction.
        const result = await forTenant(who, (client) =>
          client.query(entry.sql, [who.orgId]),
        );
        const rows = result.rows as Array<Record<string, unknown>>;
        const summary =
          rows.length === 0
            ? `${entry.title}: no rows. ${NO_DATA}`
            : `${entry.title} (${rows.length} row(s)):\n${rowsToText(rows)}`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { question, rows },
        };
      } catch (error) {
        return toolError(
          `Could not answer "${question}" (${error instanceof Error ? error.message : "unknown error"}). Try again, or describe_schema first to see what exists.`,
        );
      }
    },
  );

  // ── compare_designs (READ) ─────────────────────────────────────────────
  // The teaching tool: same question, both designs, totals and the anomaly
  // that explains the gap. Also read-only, also scoped by the token's
  // company — the flat table carries org_id too, for exactly this reason.
  server.registerTool(
    "compare_designs",
    {
      title: "Compare designs",
      description:
        "Run the SAME business question against the old flat spreadsheet table (staging.flat_sales) and the normalized tables, then report both row sets, both totals, the numeric difference and the anomaly that explains it. Use when the user asks why normalization matters, what anomalies a flat spreadsheet causes, how the old sheet's numbers differ, or to demonstrate first/second/third normal form on real data. Questions: monthly_revenue, top_products, best_customers, order_count (the control that matches).",
      inputSchema: z.object({
        question: z
          .enum(COMPARE_QUESTIONS)
          .describe("Which question to run against both designs."),
      }),
      outputSchema: z.object({
        question: z.enum(COMPARE_QUESTIONS),
        flat: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Rows from staging.flat_sales (the spreadsheet design)."),
        normalized: z
          .array(z.record(z.string(), z.unknown()))
          .describe("Rows from the 3NF tables."),
        totals: z.object({
          flat: z.number().describe("Sum of totalColumn over the flat rows."),
          normalized: z.number().describe("Sum of totalColumn over the normalized rows."),
          difference: z
            .number()
            .describe("normalized minus flat; 0 means both designs agree."),
        }),
        anomaly: z.string().describe("Why the two designs differ (or why they don't)."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        const entry = COMPARE[question];
        // One tenant transaction for BOTH reads: the two totals must come
        // from the same company and the same moment, or the comparison
        // would be measuring a race instead of a design.
        const { flat, normalized } = await forTenant(who, async (client) => {
          const flat = await client.query(entry.flatSql, [who.orgId]);
          const normalized = await client.query(entry.normalizedSql, [who.orgId]);
          return { flat, normalized };
        });
        const flatRows = flat.rows as Array<Record<string, unknown>>;
        const normalizedRows = normalized.rows as Array<Record<string, unknown>>;

        const sum = (rows: Array<Record<string, unknown>>): number =>
          rows.reduce((total, row) => {
            const value = Number(row[entry.totalColumn] ?? 0);
            return total + (Number.isFinite(value) ? value : 0);
          }, 0);

        const flatTotal = sum(flatRows);
        const normalizedTotal = sum(normalizedRows);
        const difference = normalizedTotal - flatTotal;

        const summary = [
          `${entry.title} — flat sheet vs normalized tables (company: ${who.orgId})`,
          `flat total: ${flatTotal} | normalized total: ${normalizedTotal} | difference: ${difference}`,
          "",
          `FLAT (staging.flat_sales):\n${rowsToText(flatRows)}`,
          "",
          `NORMALIZED (customers/orders/order_items/products):\n${rowsToText(normalizedRows)}`,
          "",
          `Why: ${entry.anomaly}`,
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            question,
            flat: flatRows,
            normalized: normalizedRows,
            totals: { flat: flatTotal, normalized: normalizedTotal, difference },
            anomaly: entry.anomaly,
          },
        };
      } catch (error) {
        return toolError(
          `Could not compare designs for "${question}" (${error instanceof Error ? error.message : "unknown error"}). Try again.`,
        );
      }
    },
  );
}
