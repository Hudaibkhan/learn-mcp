// The seed script: copies the demo company's sales data into YOUR company,
// so the account you sign in with sees a year of data through the tools.
//
//   npm run db:seed -- --org <your-company-id> [--force]
//
// Why a copy and not fresh inserts: the migrations already loaded one
// complete, consistent dataset for the demo company ('demo-stockroom').
// Every table's primary key starts with org_id, so re-inserting the same
// rows under a different org_id collides with nothing — the company is
// part of every key, which is exactly the tenant rule this step teaches.
//
// Find your company id (Better Auth keeps it in D1; business data never
// does — this is a one-off lookup, not something the tools read):
//   npx wrangler d1 execute learn-mcp-step-06-auth --remote `
//     --command "SELECT id, name FROM organization"

import { Client } from "pg";

const DEMO_ORG = "demo-stockroom";

// Child tables before parents (foreign keys carry org_id and point at the
// parent), both for the insert and — with --force — for the delete.
const COPY: ReadonlyArray<{ table: string; columns: string }> = [
  { table: "customers", columns: "customer_id, name, email, city" },
  { table: "categories", columns: "name" },
  {
    table: "products",
    columns: "sku, name, category_name, list_price",
  },
  { table: "orders", columns: "order_id, order_date, customer_id" },
  {
    table: "order_items",
    columns: "order_id, line_no, item_no, sku, quantity, unit_price",
  },
  {
    table: "staging.flat_sales",
    columns:
      "order_id, line_no, order_date, customer_name, customer_email, " +
      "customer_city, product_sku, product_name, category_name, " +
      "unit_price, quantity, bundle",
  },
];

function usage(): never {
  console.error(
    "Usage: npm run db:seed -- --org <your-company-id> [--force]\n" +
      "  --org    the organization id to seed (required)\n" +
      "  --force  replace that company's existing sales rows with the demo data",
  );
  process.exit(1);
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const orgFlag = args.indexOf("--org");
  const targetOrg = orgFlag === -1 ? undefined : args[orgFlag + 1];
  const force = args.includes("--force");

  if (!targetOrg || targetOrg.startsWith("--")) usage();
  if (targetOrg === DEMO_ORG) {
    console.error(
      `Refusing: "${DEMO_ORG}" is the demo company the migrations already seeded.`,
    );
    process.exit(1);
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is not set — put it in .dev.vars first.");
    process.exit(1);
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("connection error", error.message));

  try {
    await client.connect();

    const existing = await client.query<{ count: string }>(
      "SELECT count(*) AS count FROM orders WHERE org_id = $1",
      [targetOrg],
    );
    const alreadySeeded = Number(existing.rows[0]?.count ?? 0) > 0;

    if (alreadySeeded && !force) {
      console.error(
        `Company "${targetOrg}" already has ${existing.rows[0]?.count} orders — ` +
          "seeding again would duplicate them. Use --force to replace them with the demo data.",
      );
      process.exit(1);
    }

    console.log(`Seeding "${targetOrg}" from demo company "${DEMO_ORG}"…`);
    await client.query("BEGIN");
    try {
      // The company this script writes FOR — set exactly the way
      // src/tenant.ts's forTenant sets it for a tool (book lesson 19.8).
      // FORCE row-level security applies to the table owner too, so the
      // seed sets the company rather than relying on owning the table.
      // The rows copied FROM the demo company are read through this same
      // owner connection; if the owner role ever loses its BYPASSRLS, that
      // read starts failing closed (zero rows copied) instead of leaking —
      // the right direction to fail.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        targetOrg,
      ]);

      if (alreadySeeded) {
        // Parents last: order_items references orders and products, orders
        // references customers, products references categories.
        for (const { table } of [...COPY].reverse()) {
          const removed = await client.query(
            `DELETE FROM ${table} WHERE org_id = $1`,
            [targetOrg],
          );
          console.log(`  cleared ${table}: ${removed.rowCount} row(s)`);
        }
      }

      let total = 0;
      for (const { table, columns } of COPY) {
        const inserted = await client.query(
          `INSERT INTO ${table} (org_id, ${columns})
           SELECT $1, ${columns} FROM ${table} WHERE org_id = $2`,
          [targetOrg, DEMO_ORG],
        );
        total += inserted.rowCount ?? 0;
        console.log(`  ${table}: +${inserted.rowCount} row(s)`);
      }

      await client.query("COMMIT");
      console.log(
        `Done — ${total} row(s) now belong to "${targetOrg}". Sign in and ask the model a sales question.`,
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

run().catch((error: unknown) => {
  console.error("Seed failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
