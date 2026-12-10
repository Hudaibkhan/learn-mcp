import { describe, expect, it } from "vitest";
import { query } from "../src/db";

// The least-privilege claim, checked against the database itself instead of
// trusted because a migration file says so (book lesson 19.8).
//
// WHY THIS MATTERS MORE THAN ANY OTHER ASSERTION IN THIS STEP:
// A role with BYPASSRLS skips EVERY row-level security policy — silently,
// with no error. If the connector ever got that attribute (for instance by
// being recreated through the Neon console/API, which enrols new roles in
// neon_superuser), every tenant-isolation test below would still "pass"
// while production leaked. So the attribute is read from pg_roles here.

type RoleRow = {
  rolname: string;
  rolbypassrls: boolean;
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
};

describe("the connector role is least-privilege", () => {
  it("exists, can log in, and does NOT have BYPASSRLS", async () => {
    const result = await query<RoleRow>(
      `SELECT rolname, rolbypassrls, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole
         FROM pg_roles
        WHERE rolname = 'learn_mcp_connector'`,
    );
    const role = result.rows[0];
    // A missing role would make every tool connection fail — say which one.
    expect(role, "learn_mcp_connector is missing: run db:migrate").toBeDefined();
    expect(role!.rolcanlogin).toBe(true);
    // THE assertion: true would mean RLS is decorative on this server.
    expect(
      role!.rolbypassrls,
      "learn_mcp_connector has BYPASSRLS — it would see every company's rows",
    ).toBe(false);
    expect(role!.rolsuper).toBe(false);
    expect(role!.rolcreatedb).toBe(false);
    expect(role!.rolcreaterole).toBe(false);
  });

  it("can read and write business rows but cannot TRUNCATE or change the schema", async () => {
    // has_table_privilege answers from the catalog: what the database would
    // actually allow if the connector tried it today.
    const result = await query<{
      sel: boolean;
      ins: boolean;
      upd: boolean;
      del: boolean;
      trunc: boolean;
      create: boolean;
      alter: boolean;
    }>(
      `SELECT has_table_privilege('learn_mcp_connector', 'orders', 'SELECT')     AS sel,
              has_table_privilege('learn_mcp_connector', 'orders', 'INSERT')     AS ins,
              has_table_privilege('learn_mcp_connector', 'orders', 'UPDATE')     AS upd,
              has_table_privilege('learn_mcp_connector', 'orders', 'DELETE')     AS del,
              has_table_privilege('learn_mcp_connector', 'orders', 'TRUNCATE')   AS trunc,
              has_schema_privilege('learn_mcp_connector', 'public', 'CREATE')    AS create,
              has_schema_privilege('learn_mcp_connector', 'public', 'USAGE')     AS can_usage`,
    );
    const row = result.rows[0];
    expect(row, "catalog query returned no row").toBeDefined();
    expect(row!.sel).toBe(true);
    expect(row!.ins).toBe(true);
    expect(row!.upd).toBe(true);
    expect(row!.del).toBe(true);
    // Row-level security does NOT apply to TRUNCATE, so the only thing that
    // stops a tenant's data being emptied is never granting the privilege.
    expect(row!.trunc).toBe(false);
    // The connector reads the schema but can never change it.
    expect(row!.create).toBe(false);
  });

  it("leaves no SECURITY DEFINER function, view or materialized view behind", async () => {
    // Book lesson 19.10: each of these is a way to reach rows outside the
    // caller's company, because it runs with its OWNER's rights rather than
    // the caller's. The step creates none — this test fails the day one
    // appears. (A view would have to be `WITH (security_invoker = true)` to
    // be safe, and at this step there is no reason to have one at all.)
    const definer = await query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`,
    );
    const views = await query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')`,
    );
    expect(definer.rows[0]!.count, "a SECURITY DEFINER function exists").toBe(0);
    expect(views.rows[0]!.count, "a view or materialized view exists").toBe(0);
  });
});

// The catalog side of migration 0006: the POLICY is on, forced, and
// written for every role — checked against pg_class/pg_policy instead of
// trusted because the migration file says so. (test/data-matrix.test.ts
// checks the behaviour; this checks the declaration that produces it.)
describe("row-level security is declared on every business table", () => {
  // Every table that carries org_id. A table added by a later migration
  // must be added HERE too — and must get its own policy, or this list
  // fails first and the matrix second.
  const TABLES = [
    "public.categories",
    "public.company_settings",
    "public.customers",
    "public.order_items",
    "public.orders",
    // Step 8's pgvector tables: same org_id-in-every-key shape, so the same
    // policy and the same checks apply to them (migration 0008).
    "public.policy_documents",
    "public.policy_passages",
    "public.products",
    "staging.flat_sales",
    "staging.flat_sales_1nf",
    "staging.lines_2nf",
    "staging.orders_2nf",
  ];

  it("has row security ENABLED and FORCED on every one of them", async () => {
    const result = await query<{
      table: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT n.nspname || '.' || c.relname AS table,
              c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging')
          AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'
        ORDER BY 1`,
    );
    expect(result.rows.map((row) => row.table)).toEqual([...TABLES].sort());
    for (const row of result.rows) {
      expect(row.relrowsecurity, `${table(row)}: row-level security is OFF`).toBe(true);
      // FORCE: the policy applies to the table OWNER too, so owning the
      // table (or one day losing BYPASSRLS) is not a way around it.
      expect(row.relforcerowsecurity, `${table(row)}: row-level security is not FORCED`).toBe(true);
    }
  });

  it("declares ONE policy per table that applies to ALL roles, with both clauses", async () => {
    const result = await query<{
      table: string;
      policies: number;
      all_roles: boolean;
      both_clauses: boolean;
    }>(
      `SELECT n.nspname || '.' || c.relname AS table,
              count(p.oid)::int AS policies,
              -- polroles holding ONLY the zero oid = the policy applies to
              -- PUBLIC, i.e. every role: no "TO <role>" clause in the
              -- migration. (A policy limited to one role would list that
              -- role's oid here instead.)
              bool_and(p.polroles = '{0}') AS all_roles,
              -- USING picks the rows, WITH CHECK picks the rows that may
              -- be written; a policy with only one of the two would let
              -- INSERTs through unchecked.
              bool_and(p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL) AS both_clauses
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = 'tenant_isolation'
        WHERE n.nspname IN ('public', 'staging')
          AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'
        GROUP BY 1
        ORDER BY 1`,
    );
    expect(result.rows.map((row) => row.table)).toEqual([...TABLES].sort());
    for (const row of result.rows) {
      expect(row.policies, `${table(row)}: the tenant_isolation policy is missing`).toBe(1);
      expect(row.all_roles, `${table(row)}: the policy applies to some roles only`).toBe(true);
      expect(row.both_clauses, `${table(row)}: the policy lacks USING or WITH CHECK`).toBe(true);
    }
  });

  it("lets NEITHER role TRUNCATE any table", async () => {
    // Row-level security does not apply to TRUNCATE (book lesson 19.10):
    // it empties whole tables regardless of any policy. So the right is
    // simply never granted — to the connector (migration 0005) and to the
    // table owner as well (migration 0006 revoked its implicit right).
    const result = await query<{ table: string; owner_trunc: boolean; conn_trunc: boolean }>(
      `SELECT n.nspname || '.' || c.relname AS table,
              has_table_privilege('neondb_owner', n.nspname || '.' || c.relname, 'TRUNCATE')
                AS owner_trunc,
              has_table_privilege('learn_mcp_connector', n.nspname || '.' || c.relname, 'TRUNCATE')
                AS conn_trunc
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging')
          AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'
        ORDER BY 1`,
    );
    expect(result.rows.map((row) => row.table)).toEqual([...TABLES].sort());
    for (const row of result.rows) {
      expect(row.owner_trunc, `${table(row)}: the owner can still TRUNCATE it`).toBe(false);
      expect(row.conn_trunc, `${table(row)}: the connector can still TRUNCATE it`).toBe(false);
    }
  });

  it("keeps the connector out of the migration bookkeeping", async () => {
    // schema_migrations carries no org_id and is not business data — the
    // connector has no business reading which migrations ran. Migration
    // 0006 revoked the blanket grant 0005 had given it.
    const result = await query<{ sel: boolean; ins: boolean }>(
      `SELECT has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'SELECT') AS sel,
              has_table_privilege('learn_mcp_connector', 'public.schema_migrations', 'INSERT') AS ins`,
    );
    expect(result.rows[0]!.sel, "the connector can read schema_migrations").toBe(false);
    expect(result.rows[0]!.ins, "the connector can write schema_migrations").toBe(false);
  });

  // Shorthand so an assertion failure names the table, not a row object.
  function table(row: { table: string }): string {
    return row.table;
  }
});
