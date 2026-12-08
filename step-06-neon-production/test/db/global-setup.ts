// Vitest GLOBAL setup: runs ONCE in the main process, before any test
// worker starts. That is the only place a destructive `--fresh` is safe —
// if each test file migrated on its own, two files would drop each other's
// schema mid-run.
//
// What it does: points the run at TEST_DATABASE_URL (a disposable Neon test
// branch), drops every non-system schema, and re-applies the committed
// numbered migrations in order. Every test therefore reads a schema this
// run created — a real Postgres, real constraints, no mocks (book lesson
// 17.3).

import { spawnSync } from "node:child_process";
import path from "node:path";
import { Client } from "pg";
import "../dev-vars.ts"; // loads .dev.vars into process.env first

const ROOT = path.join(import.meta.dirname, "..", "..");

// ── the second company the tests need ─────────────────────────────────────
// Row-level security proves itself by separating TWO companies, and the
// migrations only seed one ('demo-stockroom'). So the test run also gets a
// small second company, 'victim-org', with a complete foreign-key chain
// (category → product → customer → orders → order_items, plus one row in
// every staging table) — every table therefore has rows for BOTH companies,
// which is what makes the data matrix and the query check meaningful.
//
// Its data is deliberately DIFFERENT from the demo company's: same product
// sku (copied from the demo catalogue, so a query filtered by sku returns
// one row for each company and only the org filter can tell them apart),
// different name and price, two orders in a single month, a second customer
// with no orders. Written here — in global setup, on the owner connection —
// never in a migration: production must not contain a company called
// victim-org.
async function seedVictimCompany(): Promise<void> {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  client.on("error", (error) => console.error("fixture connection error", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      // Read the demo company's first product first — it must be read as
      // DEMO (row-level security is already on by this point), then the
      // victim rows are written as victim-org. Two settings, one
      // transaction, exactly like forTenant does per request.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        "demo-stockroom",
      ]);
      const demoProduct = await client.query<{ sku: string; name: string; list_price: string }>(
        "SELECT sku, name, list_price FROM products WHERE org_id = $1 ORDER BY sku LIMIT 1",
        ["demo-stockroom"],
      );
      const product = demoProduct.rows[0];
      if (!product) {
        throw new Error("the demo company has no products — migrations did not seed");
      }

      await client.query("SELECT set_config('app.tenant_id', $1, true)", ["victim-org"]);
      await client.query(
        "INSERT INTO categories (org_id, name) VALUES ('victim-org', 'Victim Category')",
      );
      await client.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
           ('victim-org', 1, 'Victim Customer', 'victim@evil.test', 'Victimville'),
           ('victim-org', 999999, 'Hidden Victim Customer', 'hidden@evil.test', 'Victimville')`,
      );
      // The SAME sku as the demo company, at a different name and price:
      // a sku-filtered query returns one row for each company, so only an
      // org_id filter can separate the two results.
      await client.query(
        `INSERT INTO products (org_id, sku, name, category_name, list_price)
         VALUES ('victim-org', $1, 'Victim ' || $2, 'Victim Category', $3::numeric + 111)`,
        [product.sku, product.name, product.list_price],
      );
      await client.query(
        `INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES
           ('victim-org', 1, DATE '2026-06-01', 1),
           ('victim-org', 2, DATE '2026-06-02', 1)`,
      );
      // Two different unit prices for the same product, so price_changes
      // (MIN <> MAX) has an answer for this company too.
      await client.query(
        `INSERT INTO order_items (org_id, order_id, line_no, item_no, sku, quantity, unit_price) VALUES
           ('victim-org', 1, 1, 1, $1, 2, $2::numeric),
           ('victim-org', 2, 1, 1, $1, 1, GREATEST(round($2::numeric / 2, 2), 0.01))`,
        [product.sku, product.list_price],
      );
      // One flat-sheet row and one row in each intermediate staging table,
      // so EVERY table carries this company's rows too.
      await client.query(
        `INSERT INTO staging.flat_sales
           (org_id, order_id, line_no, order_date, customer_name, customer_email,
            customer_city, product_sku, product_name, category_name, unit_price, quantity)
         VALUES ('victim-org', 1, 1, DATE '2026-06-01', 'Victim Customer', 'victim@evil.test',
                 'Victimville', $1, 'Victim ' || $2, 'Victim Category', $3::numeric, 2)`,
        [product.sku, product.name, product.list_price],
      );
      await client.query(
        `INSERT INTO staging.flat_sales_1nf
           (org_id, order_id, line_no, item_no, order_date, customer_name, customer_email,
            customer_city, product_sku, product_name, category_name, unit_price, quantity)
         VALUES ('victim-org', 1, 1, 1, DATE '2026-06-01', 'Victim Customer', 'victim@evil.test',
                 'Victimville', $1, 'Victim ' || $2, 'Victim Category', $3::numeric, 2)`,
        [product.sku, product.name, product.list_price],
      );
      await client.query(
        `INSERT INTO staging.orders_2nf
           (org_id, order_id, order_date, customer_name, customer_email, customer_city)
         VALUES ('victim-org', 1, DATE '2026-06-01', 'Victim Customer', 'victim@evil.test', 'Victimville')`,
      );
      await client.query(
        `INSERT INTO staging.lines_2nf
           (org_id, order_id, line_no, item_no, product_sku, product_name,
            category_name, unit_price, quantity)
         VALUES ('victim-org', 1, 1, 1, $1, 'Victim ' || $2, 'Victim Category', $3::numeric, 2)`,
        [product.sku, product.name, product.list_price],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

export default function setup(): Promise<void> {
  if (!process.env.TEST_DATABASE_URL) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Point it at a disposable Neon test branch " +
        "(put it in .dev.vars next to DATABASE_URL, see .dev.vars.example). " +
        "Tests refuse to run against the dev or production database.",
    );
  }

  // npm runs scripts/migrate.ts with Node's type stripping; --fresh --test
  // drops every non-system schema on the TEST database and re-applies the
  // migrations in order.
  const result = spawnSync(
    "npm",
    ["run", "db:migrate:fresh", "--", "--test"],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: process.env,
      shell: process.platform === "win32", // npm.cmd on Windows
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `fresh migration of the test database failed (exit ${result.status}):\n` +
        `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }

  // The migrations seed one company; the isolation tests need two.
  return seedVictimCompany();
}
