-- 0002_tenants: the isolation catalog — WHICH database each company's rows
-- live in (step 7, "Route shared and dedicated tenants").
--
-- Why this table lives in D1 (the auth database), not in Neon:
-- the tenant router must read a company's tier BEFORE it chooses which
-- database to open, so the fact that picks the database cannot itself live
-- behind that choice. D1 is reached unconditionally (it holds users,
-- sessions and memberships), which makes it the control plane: one lookup
-- here decides whether the next query goes to the shared Hyperdrive or to
-- the company's own.
--
-- Rows: one per company that has an entry. A company with NO row is
-- shared-tier — the safe default (src/identity.ts resolveTenant): shared
-- routing keeps row-level security in front of every query, and the tier
-- a company starts on is the tier whose absence cannot leak.
--
--   "orgId"   the company, matching Better Auth's organization.id
--   "tier"    'shared' | 'enterprise' — CHECK enforces the two known
--             values, so a typo cannot become a third database choice
--   "binding" which Hyperdrive binding routes this company:
--             'HYPERDRIVE' (the shared config) or 'HYPERDRIVE_ENTERPRISE'
--             (the dedicated one). Stored per row so promoting a company
--             is a data change, never a deploy.

CREATE TABLE "tenants" (
  "orgId"   TEXT PRIMARY KEY
            REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier"    TEXT NOT NULL DEFAULT 'shared'
            CHECK ("tier" IN ('shared', 'enterprise')),
  "binding" TEXT NOT NULL DEFAULT 'HYPERDRIVE'
            CHECK ("binding" IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "createdAt" TEXT NOT NULL DEFAULT (datetime('now'))
);
