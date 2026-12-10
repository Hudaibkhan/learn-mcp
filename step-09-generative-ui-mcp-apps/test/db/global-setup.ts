// Vitest GLOBAL setup: runs ONCE in the main process, before any test
// worker starts. That is the only place a destructive `--fresh` is safe —
// if each test file migrated on its own, two files would drop each other's
// schema mid-run.
//
// What it does: rebuilds BOTH disposable test databases from the committed
// migrations — the shared one (TEST_DATABASE_URL, behind row-level
// security) and the dedicated one (TEST_ENTERPRISE_DATABASE_URL, behind
// the tenant router) — then seeds the companies the isolation suites act
// as. Every test therefore reads a schema this run created — a real
// Postgres, real constraints, no mocks (book lesson 17.3). A suite that
// proved isolation on a stale branch would prove nothing.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { Client } from "pg";
import { testEmbed } from "../../src/embed.ts";
import { embedProductDescriptions, replaceOrgPolicies } from "../../scripts/lib/embed-db.ts";
import { loadPolicies, type PolicyFile } from "../../scripts/lib/policies.ts";
import "../dev-vars.ts"; // loads .dev.vars into process.env first

const ROOT = path.join(import.meta.dirname, "..", "..");
const POLICIES_DIR = path.join(ROOT, "data", "policies");

// ── the other shared-tier company the tests need ───────────────────────────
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
      // Settings too: EVERY table carries this company's rows, so the
      // isolation matrix has both companies' rows to separate. EUR —
      // visibly different from the demo company's USD, so a cross-tenant
      // settings read that leaks would be obvious.
      await client.query(
        `INSERT INTO company_settings (org_id, key, value)
         VALUES ('victim-org', 'currency', '"EUR"')`,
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

// ── the two companies the cross-tenant suite acts as ───────────────────────
// Prompt 7's suite (test/tenancy/cross-tenant.test.ts) acts as company A
// and company B and tries to reach B through every tool, so both need real
// rows in their OWN database before the first test runs:
//
//   xt_alpha  the SHARED test database — 2 orders (July), USD settings.
//   xt_beta   the ENTERPRISE test database — 3 orders (August), GBP
//             settings, customer id 77 and a sku no shared company
//             carries. Different counts, dates, cities and currencies on
//             purpose: when a result mentions "Betaburg" or3 orders while
//             acting as alpha, exactly one thing went wrong.
//
// Written here, on the owner connection, never in a migration — production
// must not contain these companies (the same rule as victim-org above).
// Every write sets the company first, exactly like forTenant does per
// request, so the seeds obey the same row policies the tools do.

type SeedSpec = {
  org: string;
  customer: { id: number; name: string; email: string; city: string };
  product: { sku: string; name: string; category: string; price: number };
  orders: Array<{ id: number; date: string }>;
  currency: string;
};

const ALPHA: SeedSpec = {
  org: "xt_alpha",
  customer: { id: 1, name: "Alpha Retail Co", email: "buyer@alpha.test", city: "Alphaville" },
  product: { sku: "SKU-ALPHA", name: "Alpha Widget", category: "Alpha Category", price: 10 },
  orders: [
    { id: 1, date: "2026-07-01" },
    { id: 2, date: "2026-07-02" },
  ],
  currency: "USD",
};

const BETA: SeedSpec = {
  org: "xt_beta",
  customer: { id: 77, name: "Beta Wholesale Ltd", email: "buy@beta.test", city: "Betaburg" },
  product: { sku: "SKU-BETA", name: "Beta Gadget", category: "Beta Category", price: 50 },
  orders: [
    { id: 1, date: "2026-08-01" },
    { id: 2, date: "2026-08-02" },
    { id: 3, date: "2026-08-03" },
  ],
  currency: "GBP",
};

async function seedCompanyRows(connectionString: string, spec: SeedSpec): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("fixture connection error", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [spec.org]);
      const { org, customer, product, orders } = spec;

      await client.query(`INSERT INTO categories (org_id, name) VALUES ($1, $2)`, [
        org,
        product.category,
      ]);
      await client.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)`,
        [org, customer.id, customer.name, customer.email, customer.city],
      );
      await client.query(
        `INSERT INTO products (org_id, sku, name, category_name, list_price) VALUES ($1, $2, $3, $4, $5)`,
        [org, product.sku, product.name, product.category, product.price],
      );

      for (const order of orders) {
        await client.query(
          `INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, $3::date, $4)`,
          [org, order.id, order.date, customer.id],
        );
        await client.query(
          `INSERT INTO order_items (org_id, order_id, line_no, item_no, sku, quantity, unit_price)
            VALUES ($1, $2, 1, 1, $3, 1, $4)`,
          [org, order.id, product.sku, product.price],
        );
        // ONE flat-sheet line per order, so compare_designs' control
        // (order_count) matches between the two designs for both companies
        // — a mismatch in a test would then mean a leak, not seed noise.
        await client.query(
          `INSERT INTO staging.flat_sales
             (org_id, order_id, line_no, order_date, customer_name, customer_email,
              customer_city, product_sku, product_name, category_name, unit_price, quantity)
           VALUES ($1, $2, 1, $3::date, $4, $5, $6, $7, $8, $9, $10, 1)`,
          [
            org,
            order.id,
            order.date,
            customer.name,
            customer.email,
            customer.city,
            product.sku,
            product.name,
            product.category,
            product.price,
          ],
        );
        await client.query(
          `INSERT INTO staging.flat_sales_1nf
             (org_id, order_id, line_no, item_no, order_date, customer_name, customer_email,
              customer_city, product_sku, product_name, category_name, unit_price, quantity)
           VALUES ($1, $2, 1, 1, $3::date, $4, $5, $6, $7, $8, $9, $10, 1)`,
          [
            org,
            order.id,
            order.date,
            customer.name,
            customer.email,
            customer.city,
            product.sku,
            product.name,
            product.category,
            product.price,
          ],
        );
        await client.query(
          `INSERT INTO staging.orders_2nf
             (org_id, order_id, order_date, customer_name, customer_email, customer_city)
           VALUES ($1, $2, $3::date, $4, $5, $6)`,
          [org, order.id, order.date, customer.name, customer.email, customer.city],
        );
        await client.query(
          `INSERT INTO staging.lines_2nf
             (org_id, order_id, line_no, item_no, product_sku, product_name, category_name, unit_price, quantity)
           VALUES ($1, $2, 1, 1, $3, $4, $5, $6, 1)`,
          [org, order.id, product.sku, product.name, product.category, product.price],
        );
      }

      await client.query(
        `INSERT INTO company_settings (org_id, "key", "value") VALUES ($1, 'currency', $2::jsonb)`,
        [org, JSON.stringify(spec.currency)],
      );

      await client.query("COMMIT");
      console.log(
        `Seeded ${org}: ${orders.length} orders, ${spec.currency} ` +
          `(${describeHost(connectionString)})`,
      );
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

// Show host only — never the password that rides in the URL.
function describeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "unknown host";
  }
}

// ── policies and embeddings (step 8) ───────────────────────────────────────
// The same rows `npm run embed` writes, loaded with the SAME code
// (scripts/lib/embed-db.ts) but with the deterministic test embedder —
// tests never call Workers AI (remoteBindings is off), and a database
// whose passages were embedded by one model and searched by another is
// two coordinate systems (book lesson 19.14).
//
// Loaded into BOTH test databases, for EVERY company: the isolation
// suites then prove the org filter separates companies whose passages
// physically sit in the same database — a stronger proof than keeping
// them apart by database alone. The routing itself stays covered by
// step 7's suite (settings and orders differ per database).
const FIXTURE_POLICIES: Record<string, string> = {
  // Deliberately near-identical wording across companies: an early
  // payment discount exists for all three, at different numbers. A search
  // for it that returns another company's row is a leak, visible at once.
  "victim-org": "Victim refund window is 60 days after delivery.",
  xt_alpha: "Alpha Retail pays within 15 days for a 3 percent early payment discount.",
  xt_beta: "Beta Wholesale pays within 30 days for a 5 percent early payment discount.",
};

function fixturePolicyFile(orgId: string): PolicyFile {
  return {
    orgId,
    documentId: "test-rules",
    title: `${orgId} test rules`,
    rules: [{ rule: 1, line: 1, content: FIXTURE_POLICIES[orgId]! }],
  };
}

async function seedPoliciesAndEmbeddings(connectionString: string): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("policy fixture connection error", error.message));
  await client.connect();
  try {
    // The real companies, from the files on disk — the production path.
    const policies = await loadPolicies(POLICIES_DIR);
    const byOrg = new Map<string, PolicyFile[]>();
    for (const file of policies) {
      const list = byOrg.get(file.orgId) ?? [];
      list.push(file);
      byOrg.set(file.orgId, list);
    }
    for (const [orgId, files] of byOrg) {
      const written = await replaceOrgPolicies(client, orgId, files, testEmbed);
      const passages = written.reduce((sum, doc) => sum + doc.passages, 0);
      console.log(`Seeded policies ${orgId}: ${passages} passage(s) (${describeHost(connectionString)})`);
    }
    // The isolation companies' own searchable rows (see FIXTURE_POLICIES).
    for (const orgId of Object.keys(FIXTURE_POLICIES)) {
      await replaceOrgPolicies(client, orgId, [fixturePolicyFile(orgId)], testEmbed);
      console.log(`Seeded policies ${orgId}: 1 passage(s) (${describeHost(connectionString)})`);
    }
    const products = await embedProductDescriptions(client, testEmbed);
    console.log(`Embedded ${products} product description(s) (${describeHost(connectionString)})`);
  } finally {
    await client.end().catch(() => {});
  }
}

// One npm script, checked: a failed rebuild must fail the whole run, not
// leave the next test reading a half-built database.
function runNpm(args: string[]): void {
  const result = spawnSync("npm", args, {
    cwd: ROOT,
    encoding: "utf8",
    env: process.env,
    shell: process.platform === "win32", // npm.cmd on Windows
  });
  if (result.status !== 0) {
    throw new Error(
      `${args.join(" ")} failed (exit ${result.status}):\n` +
        `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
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
  if (!process.env.TEST_ENTERPRISE_DATABASE_URL) {
    throw new Error(
      "TEST_ENTERPRISE_DATABASE_URL is not set. The dedicated tier needs its own " +
        "disposable test branch (put it in .dev.vars next to TEST_DATABASE_URL, " +
        "see .dev.vars.example) — the tenant router opens a second database and " +
        "the cross-tenant suite proves the two stay apart.",
    );
  }

  // BOTH test databases, rebuilt from the committed migrations in order:
  // --fresh drops every non-system schema on the named test branch and
  // re-applies 0001…0008 (Node runs these with type stripping).
  runNpm(["run", "db:migrate:fresh", "--", "--test"]);
  runNpm(["run", "db:migrate:fresh", "--", "--test-enterprise"]);

  // The tests connect as learn_mcp_connector on BOTH branches (the
  // Hyperdrive emulations in vitest.config.ts rewrite the URLs to that
  // role). A fresh schema creates the role with no password, so set it
  // here: idempotent, and a brand-new test branch needs no manual step.
  runNpm(["run", "db:set-connector-password", "--", "--test"]);
  runNpm(["run", "db:set-connector-password", "--", "--test-enterprise"]);

  // The migrations seed one company; the isolation tests need their own.
  // Policies and embeddings come last: they need the schema AND the
  // seeded products (product descriptions are embedded too).
  return (async () => {
    await seedCompanyRows(process.env.TEST_DATABASE_URL!, ALPHA);
    await seedCompanyRows(process.env.TEST_ENTERPRISE_DATABASE_URL!, BETA);
    await seedVictimCompany();
    await seedPoliciesAndEmbeddings(process.env.TEST_DATABASE_URL!);
    await seedPoliciesAndEmbeddings(process.env.TEST_ENTERPRISE_DATABASE_URL!);
  })();
}
