// The check OF THE QUERIES THEMSELVES (book lesson 19.12) — the one test
// the data matrix cannot replace.
//
// WHY IT EXISTS: row-level security filters rows even when a query
// forgot its org_id filter. So a tool whose query lost its company
// condition still passes every cell of test/data-matrix.test.ts: the
// POLICY quietly hides the foreign rows the query would have returned.
// That is excellent for production and useless as a test — the bug would
// sit there until the day a role with BYPASSRLS (a migration, a console
// session, a future superuser) ran the same query and saw everything.
//
// HOW THIS CATCHES IT: run the EXACT statements the tools run — same SQL,
// same parameters except the company — as the owner role, which bypasses
// row-level security, with NO company set on the connection. With the
// policy out of the way, the only thing that can separate the two runs is
// the query's own org_id filter:
//
//   query WITH an org filter    → company A's rows ≠ company V's rows
//   query WITHOUT an org filter → both runs return the SAME rows → FAIL
//
// Every builder in src/sales.ts and src/orders.ts is exported for this
// file (see the "query builders" comment in orders.ts), so the test runs
// the statements the tools ACTUALLY run — not a copy that could drift.
//
// Static companion: every statement must at least MENTION org_id, and
// create_order's INSERTs must bind the company as their first parameter.
// The differential then proves the mention is a real filter.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withConnection } from "../src/db";
import { CREATE_ORDER_SQL, buildListOrdersQuery, buildSalesSummaryQuery } from "../src/orders";
import { COMPARE, QUESTIONS } from "../src/sales";

const A = "demo-stockroom";
const V = "victim-org";
const TIMEOUT = 30_000;

type Row = Record<string, unknown>;

// One statement, run as the owner with no company ever set on this
// connection. (The owner's BYPASSRLS attribute is what makes this
// meaningful — the sanity test below proves it still holds, so a database
// where it stopped holding fails loudly instead of making every
// differential below pass vacuously.)
async function runAsOwner(sql: string, params: unknown[]): Promise<Row[]> {
  // The test Worker binds DATABASE_URL as a plain var; the generated Env
  // only carries that key when `cf workers types` ran with a local .dev.vars
  // — never in CI — so read it through a widened view that typechecks both
  // ways.
  const url = (env as Env & { DATABASE_URL?: string }).DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not bound in this test Worker");
  return withConnection(url, async (client) => {
    const result = await client.query(sql, params);
    return result.rows as Row[];
  });
}

// The core assertion: same statement, two companies, DIFFERENT rows.
// Identical results mean nothing in the statement was doing the
// separating — the policy was, and this role cannot see policies.
function expectSeparated(label: string, aRows: Row[], vRows: Row[]): void {
  expect(
    aRows.length + vRows.length,
    `${label}: both runs came back empty — the check proves nothing`,
  ).toBeGreaterThan(0);
  expect(
    JSON.stringify(aRows),
    `${label}: company A and company V got the SAME rows with row-level ` +
      `security bypassed — this statement has no org_id filter of its own`,
  ).not.toEqual(JSON.stringify(vRows));
  // A's runs must never carry V's names (every V row is "Victim …"
  // somewhere in it).
  expect(
    JSON.stringify(aRows),
    `${label}: company A's result contains company V's data`,
  ).not.toMatch(/victim/i);
}

// The static half: a statement that never mentions org_id has nothing
// tying it to a company at all.
function expectMentionsOrg(label: string, sql: string): void {
  expect(sql, `${label}: the statement never mentions org_id`).toContain("org_id");
}

describe("the query check: statements separate companies on their own", () => {
  it(
    "the owner sees both companies with no company set — the assumption every cell rests on",
    async () => {
      const rows = await runAsOwner(
        "SELECT count(*)::int AS n FROM orders WHERE org_id = $1",
        [V],
      );
      // If row-level security applied to this connection (owner without
      // BYPASSRLS, say after a role rebuild), this would be 0 and every
      // differential below would compare empty against empty.
      expect(
        rows[0]!.n,
        "the owner role cannot see a foreign company's rows with no " +
          "tenant set — the differential check below would be vacuous",
      ).toBeGreaterThanOrEqual(2);
    },
    TIMEOUT,
  );

  it(
    "every catalog question separates the two companies by its own filter",
    async () => {
      for (const [name, entry] of Object.entries(QUESTIONS)) {
        expectMentionsOrg(`question ${name}`, entry.sql);
        const aRows = await runAsOwner(entry.sql, [A]);
        const vRows = await runAsOwner(entry.sql, [V]);
        expectSeparated(`question ${name}`, aRows, vRows);
        // The demo company's data is rich: ten named questions all have
        // an answer for it.
        expect(aRows.length, `question ${name}: demo-stockroom got no rows`).toBeGreaterThan(0);
      }
    },
    TIMEOUT,
  );

  it(
    "every compare_designs statement separates the two companies by its own filter",
    async () => {
      for (const [name, entry] of Object.entries(COMPARE)) {
        for (const side of ["flat", "normalized"] as const) {
          const sql = side === "flat" ? entry.flatSql : entry.normalizedSql;
          const label = `compare ${name}/${side}`;
          expectMentionsOrg(label, sql);
          const aRows = await runAsOwner(sql, [A]);
          const vRows = await runAsOwner(sql, [V]);
          expectSeparated(label, aRows, vRows);
        }
      }
    },
    TIMEOUT,
  );

  it(
    "list_orders' query separates the companies under every filter shape",
    async () => {
      // V's product sku, read as owner: the same sku exists in BOTH
      // companies (the fixture copied it), so the sku filter alone cannot
      // separate the runs — only the org filter can.
      const skuRows = await runAsOwner(
        "SELECT sku FROM products WHERE org_id = $1 ORDER BY sku LIMIT 1",
        [A],
      );
      const sku = skuRows[0]!.sku as string;

      const variants: Array<{ label: string; filters: Parameters<typeof buildListOrdersQuery>[0] }> =
        [
          { label: "no filters", filters: {} },
          { label: "wide date window", filters: { from: "2026-01-01", to: "2026-12-31" } },
          { label: "shared sku", filters: { sku } },
        ];

      for (const { label, filters } of variants) {
        const { sql, params } = buildListOrdersQuery(filters, A, 20);
        const { sql: sqlV, params: paramsV } = buildListOrdersQuery(filters, V, 20);
        // Same filters, same page: the ONLY difference between the two
        // statements' inputs is the company id.
        expect(sql).toBe(sqlV);
        expectMentionsOrg(`list_orders ${label}`, sql);
        const aRows = await runAsOwner(sql, params);
        const vRows = await runAsOwner(sqlV, paramsV);
        expectSeparated(`list_orders ${label}`, aRows, vRows);
      }
    },
    TIMEOUT,
  );

  it(
    "get_sales_summary's query separates the companies for every grouping",
    async () => {
      for (const by of ["month", "product", "customer"] as const) {
        const { sql, params } = buildSalesSummaryQuery(by, { from: "2026-01-01", to: "2026-12-31" }, A);
        const { sql: sqlV, params: paramsV } = buildSalesSummaryQuery(
          by,
          { from: "2026-01-01", to: "2026-12-31" },
          V,
        );
        expect(sql).toBe(sqlV);
        expectMentionsOrg(`sales summary ${by}`, sql);
        const aRows = await runAsOwner(sql, params);
        const vRows = await runAsOwner(sqlV, paramsV);
        expectSeparated(`sales summary ${by}`, aRows, vRows);
        expect(aRows.length, `sales summary ${by}: demo-stockroom got no rows`).toBeGreaterThan(0);
      }
    },
    TIMEOUT,
  );

  it(
    "create_order's reads separate the companies and its writes carry the company column",
    async () => {
      // The three reads: same customer id, same sku — only the company
      // differs, so only the org filter can change the answer.
      const reads: Array<{ label: string; sql: string; paramsA: unknown[]; paramsV: unknown[] }> = [
        {
          label: "customer lookup",
          sql: CREATE_ORDER_SQL.customer,
          paramsA: [A, 1],
          paramsV: [V, 1],
        },
        {
          label: "next order id",
          sql: CREATE_ORDER_SQL.nextOrderId,
          paramsA: [A],
          paramsV: [V],
        },
      ];
      const skuRows = await runAsOwner(
        "SELECT sku FROM products WHERE org_id = $1 ORDER BY sku LIMIT 1",
        [A],
      );
      const sku = skuRows[0]!.sku as string;
      reads.push({
        label: "price lookup",
        sql: CREATE_ORDER_SQL.products,
        paramsA: [A, [sku]],
        paramsV: [V, [sku]],
      });

      for (const read of reads) {
        expectMentionsOrg(`create_order ${read.label}`, read.sql);
        const aRows = await runAsOwner(read.sql, read.paramsA);
        const vRows = await runAsOwner(read.sql, read.paramsV);
        expectSeparated(`create_order ${read.label}`, aRows, vRows);
        expect(aRows.length, `create_order ${read.label}: demo-stockroom got no rows`).toBeGreaterThan(
          0,
        );
      }

      // The two INSERTs cannot be run differentially (they would write),
      // so they get the static check: the company is a COLUMN of the
      // insert and its first bound parameter — never interpolated, never
      // forgotten.
      for (const [label, sql] of [
        ["insert header", CREATE_ORDER_SQL.insertHeader],
        ["insert line", CREATE_ORDER_SQL.insertLine],
      ] as const) {
        expectMentionsOrg(`create_order ${label}`, sql);
        expect(
          sql,
          `create_order ${label}: the company is not the first bound parameter`,
        ).toContain("VALUES ($1");
      }
    },
    TIMEOUT,
  );
});
