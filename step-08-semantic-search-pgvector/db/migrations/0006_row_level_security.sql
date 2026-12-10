-- 0006: row-level security — the database itself keeps each company's rows
-- apart (book lessons 19.8, 19.9 and 19.10; step 6, "Add row-level
-- security").
--
-- WHY THE DATABASE AND NOT ONLY THE QUERIES:
-- A WHERE clause is one typo away from pointing at another company's rows,
-- and nobody reviews every query written under pressure. RLS makes the
-- rule structural: Postgres filters EVERY query — including one written
-- tomorrow — before a single row leaves the database.
--
-- ENABLE turns the policies on. FORCE makes them apply to the TABLE OWNER
-- too, so owning the table (which is how migrations run) is not a way
-- around them. The owner role here also has BYPASSRLS — see
-- test/roles.test.ts, which asserts the CONNECTOR does not — so FORCE is
-- the second belt: no role you can connect as skips a policy by accident.
--
-- ONE policy per table with NO `TO <role>` clause: it governs every role
-- equally, which is what the step means by "a policy for all roles (not
-- only the connector role)".
--
--   USING      which rows a SELECT / UPDATE / DELETE may touch
--   WITH CHECK which rows an INSERT / UPDATE may write: a row whose
--              org_id is not the caller's company is rejected with
--              "new row violates row-level security policy"
--
-- current_setting('app.tenant_id', true) returns NULL when no transaction
-- set the company (the `true` means "a missing setting is not an error"),
-- and `org_id = NULL` is never true — so a query with no company set sees
-- and writes NOTHING. Fail closed: the default answer is the empty table,
-- never the whole table.
--
-- WHO SETS IT: src/tenant.ts's forTenant(), once per transaction, binding
-- the company from the VERIFIED token as a PARAMETER — never string
-- interpolation (book lesson 19.9).
--
-- SCOPE: every table that carries org_id — the five business tables AND
-- the four staging tables, because staging rows are company data too and
-- a policy costs nothing. schema_migrations carries no company and is
-- bookkeeping the Worker never reads: the connector loses access to it
-- entirely at the bottom of this file.
--
-- TIMING: in a fresh build this file runs AFTER 0001-0004, which is where
-- all the demo data is loaded — those INSERTs ran before any policy
-- existed. A LATER migration that writes business rows must set the
-- company itself at the top of its transaction:
--   SELECT set_config('app.tenant_id', '<the-company-id>', true);
-- (scripts/migrate.ts runs each file in its own transaction.)

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'public.categories',
    'public.customers',
    'public.order_items',
    'public.orders',
    'public.products',
    'staging.flat_sales',
    'staging.flat_sales_1nf',
    'staging.lines_2nf',
    'staging.orders_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', table_name);
    -- Re-runnable: a rebuild or a re-apply must not stack a second policy.
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s ' ||
      'USING (org_id = current_setting(''app.tenant_id'', true)) ' ||
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      table_name
    );
  END LOOP;
END $$;

-- ── TRUNCATE: neither role may use it ─────────────────────────────────────
-- Row-level security does NOT apply to TRUNCATE (book lesson 19.10): it
-- discards whole tables regardless of any policy. So the right is simply
-- never granted — 0005 already withheld it from the connector, and the
-- table owner's implicit right is revoked here too. The owner is named
-- through current_user so the file works on any database, not just one
-- whose owner happens to be called neondb_owner. (A fresh reset uses
-- DROP SCHEMA, which is ownership, not TRUNCATE — scripts/migrate.ts.)
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM %I', current_user);
  EXECUTE format(
    'REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM %I', current_user);
END $$;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC;

-- ── schema_migrations: bookkeeping, not business data ─────────────────────
-- No org_id column, and only the migration runner (the owner) reads it.
-- 0005 granted the connector every table in public — take this one back.
REVOKE ALL ON TABLE public.schema_migrations FROM learn_mcp_connector;

-- A table added by a LATER migration must get the same ENABLE + FORCE +
-- policy treatment. test/data-matrix.test.ts asserts that every table in
-- public and staging has both flags on, so a new table without a policy
-- fails the suite instead of quietly sitting outside the guarantee.
