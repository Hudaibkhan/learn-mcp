-- 0005: the least-privilege role the Worker connects as (book lesson 19.8,
-- step 6 "Hyperdrive, branches and a least-privilege role").
--
-- WHY THIS RUNS AS SQL AND NOT IN THE NEON CONSOLE:
-- A role created in the Neon console or API joins `neon_superuser`, which
-- carries BYPASSRLS — and a role with BYPASSRLS skips EVERY row-level
-- security policy, so the isolation this step teaches would silently not
-- apply to the server. A role created with SQL gets only the basic public
-- schema privileges and NO bypass, which is exactly what we want.
--
-- WHY NO PASSWORD IN THIS FILE:
-- A migration is committed to git. The password is set out of band by
-- scripts/set-connector-password.ts, which reads CONNECTOR_PASSWORD from
-- the environment (.dev.vars, git-ignored). The role below can be created
-- without one; it simply cannot log in until the password is set.
--
-- Two roles, two jobs:
--   neondb_owner        runs the migrations (it owns the schema)
--   learn_mcp_connector what the Worker connects as: read/write rows only

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learn_mcp_connector') THEN
    -- LOGIN         it must authenticate
    -- NOBYPASSRLS   it must obey every row-level security policy
    -- NO*           it cannot create databases/roles, replicate, or alter the schema
    CREATE ROLE learn_mcp_connector
      WITH LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;

  -- Explicit connect right (Postgres grants CONNECT to PUBLIC by default,
  -- but a least-privilege role should not depend on a default nobody wrote).
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO learn_mcp_connector', current_database());
END $$;

-- ── Schema usage ────────────────────────────────────────────────────────────
GRANT USAGE ON SCHEMA public TO learn_mcp_connector;
GRANT USAGE ON SCHEMA staging TO learn_mcp_connector;

-- ── Row access only ─────────────────────────────────────────────────────────
-- SELECT/INSERT/UPDATE/DELETE on every business table. NOTE what is NOT
-- granted: TRUNCATE (row-level security does not apply to TRUNCATE, so the
-- connector must never hold it), CREATE, ALTER, DROP, REFERENCES.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO learn_mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA staging TO learn_mcp_connector;

-- Sequences: order_id and friends are generated, and INSERT needs USAGE on
-- the sequence behind them.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO learn_mcp_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA staging TO learn_mcp_connector;

-- Belt and braces: even though GRANT above never included TRUNCATE, revoke
-- it explicitly so the intent is visible and no future default can add it.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM learn_mcp_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM learn_mcp_connector;

-- Tables created by LATER migrations (step 7 onward) get the same rights
-- without another grant: default privileges apply to objects created by the
-- role that runs this statement — the owner, which runs every migration.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO learn_mcp_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO learn_mcp_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO learn_mcp_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  GRANT USAGE, SELECT ON SEQUENCES TO learn_mcp_connector;

-- Deliberately NOT created here: any SECURITY DEFINER function, any view,
-- any materialized view. Book lesson 19.10: each of those is a way to reach
-- rows outside the caller's company, and the connector must have no path to
-- one. A test asserts none exist (test/rls.test.ts).
