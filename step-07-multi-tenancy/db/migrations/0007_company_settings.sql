-- 0007: company_settings — per-company configuration (step 7, "Company
-- settings and members").
--
-- WHY SETTINGS LIVE IN NEON AND NOT IN D1 (the auth database):
-- Better Auth's D1 database holds sign-in rows and nothing the business
-- tools read. Settings are BUSINESS data: every read of them rides the
-- same transaction as the queries that use them (one transaction, one
-- company), and that only works where row-level security can enforce the
-- company — which is Neon, not D1.
--
-- WHY A KEY/VALUE TABLE AND NOT ONE COLUMN PER SETTING:
-- A new setting is then a row, not a migration, every row carries its
-- company, and the isolation matrix gets one more table to prove instead
-- of one more shape nobody remembers to check.
--
-- SEEDING: the three settings land here for 'demo-stockroom' so every
-- company has real rows from its first request (the isolation matrix
-- needs both companies' rows to separate); other companies get their own
-- on first use (the update_company_settings tool upserts). victim-org's
-- row is written by the test fixtures, never by a migration — production
-- must not contain a company called victim-org.
--
-- COLUMN NAMING: org_id, snake_case, like every other Neon business
-- table (and what the isolation matrix's generic cells write). The D1
-- tenants table uses "orgId" because Better Auth's D1 schema is
-- camelCase — two databases, two conventions, each matching its own
-- neighbours.

CREATE TABLE "company_settings" (
  org_id      TEXT NOT NULL,
  "key"       TEXT NOT NULL,
  -- JSONB, not TEXT-with-a-CHECK: Postgres itself refuses any value that
  -- is not valid JSON (json_valid() is SQLite — this table lives in Neon).
  -- node-pg hands the tool a parsed JavaScript value on read.
  "value"     JSONB NOT NULL,
  -- Postgres now() (datetime('now') is SQLite). The tools write their own
  -- ISO-8601 value on every upsert; this default only covers a row
  -- inserted straight in a console.
  "updatedAt" TEXT NOT NULL DEFAULT (now() AT TIME ZONE 'utc'),
  PRIMARY KEY (org_id, "key")
);

INSERT INTO "company_settings" (org_id, "key", "value") VALUES
  ('demo-stockroom', 'currency', '"USD"'),
  ('demo-stockroom', 'fiscalYearStart', '"01-01"'),
  ('demo-stockroom', 'salesThreshold', '0');

-- The same isolation as every other business table (book lessons 19.8 to
-- 19.10): ENABLE turns the policy on, FORCE makes it apply to the table
-- owner too, and the policy filters USING (read) and WITH CHECK (write)
-- against the company this transaction set. A query with no company set
-- matches nothing — fail closed, never all rows.
ALTER TABLE "company_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "company_settings" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON "company_settings";
CREATE POLICY tenant_isolation ON "company_settings"
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 0005's default privileges already grant the connector SELECT, INSERT,
-- UPDATE and DELETE on tables created by later migrations — that is what
-- ALTER DEFAULT PRIVILEGES was for — so no grant is repeated here. What
-- DOES need repeating is the TRUNCATE revoke from 0006: a new table hands
-- its owner the implicit right to truncate it, and RLS does not apply to
-- TRUNCATE at all (book lesson 19.10). The connector's TRUNCATE was
-- never granted in the first place; revoking it from PUBLIC and the owner
-- keeps every table in the same state the roles test checks.
REVOKE TRUNCATE ON "company_settings" FROM PUBLIC, neondb_owner;
