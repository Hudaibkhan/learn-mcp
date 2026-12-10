-- 0008: pgvector — search by meaning, inside the same database, the same
-- tables and the same row-level security as everything else (step 8;
-- book lessons 19.13 to 19.15).
--
-- WHY PGVECTOR AND NOT A VECTOR DATABASE: every company's passages sit
-- beside its orders and customers, so one backup, one set of roles and
-- ONE row-level security policy cover both. A separate vector service
-- would hold a second copy of the data in a second place where tenancy
-- has to be enforced all over again.
--
-- THE FOUR PARTS OF RETRIEVAL, as this schema stores them:
--   passages      one rule of a policy = one row in policy_passages,
--                 with the document it came from and its line number,
--                 so every answer can cite exactly where it came from
--   embeddings    the model turns each passage into 1,024 numbers,
--                 stored in `embedding vector(1024)` — the column type
--                 MUST match the model (bge-m3), or inserts fail
--   similarity    searches order by cosine distance (`<=>`); smaller is
--                 closer in meaning. No index yet: 0009 adds HNSW after
--                 the plan has been read with EXPLAIN at this size
--   company       org_id is on the SAME ROW as the embedding — the book's
--                 same-row rule (19.13): split the two and a vector index
--                 picks its nearest neighbours across every company
--                 first, then the join keeps the asking company's, and
--                 the search comes back short with no error
--
-- TIMING: RLS is already on from 0006/0007, so the products UPDATE at the
-- bottom sets the company itself as its first statement — the rule
-- scripts/migrate.ts states for every later migration that writes
-- business rows (the owner role bypasses policies today; set it anyway,
-- so the day it loses that attribute the migration still writes the
-- right company).
--
-- GRANTS: 0005's ALTER DEFAULT PRIVILEGES already gives the connector
-- SELECT/INSERT/UPDATE/DELETE on tables created by later migrations —
-- nothing to repeat. What DOES need repeating is 0006's TRUNCATE
-- revoke: a new table hands its owner the implicit right to truncate,
-- and RLS does not apply to TRUNCATE at all.

-- ── the extension ────────────────────────────────────────────────────────
-- Adds the `vector` type, the distance operators and the index support.
-- IF NOT EXISTS so a branch that already has it (Neon may enable it by
-- default) is untouched. Refuses loudly if the account forbids it — the
-- fix is enabling pgvector in the Neon console, not dropping the type.
CREATE EXTENSION IF NOT EXISTS vector;

-- ── policy_documents: the registry of a company's policy files ───────────
-- One row per document. A citation names (document_id, line), so this
-- table is what makes "discounts.md, line 3" a reference a person can
-- open. add_policy_document REPLACES a document's rows in one
-- transaction: delete the old passages, upsert this row, insert the new
-- passages — half a document is the one state no reader can reason about.
CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  document_id text        NOT NULL,
  -- A short human-readable label ("Discount policy") shown beside the id
  -- ("discounts.md") when a tool reports a citation.
  title       text        NOT NULL,
  -- When this version replaced the previous one — the only versioning
  -- this step needs: the old passages are gone, this says when.
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id),
  CHECK (org_id <> '' AND document_id <> '' AND title <> '')
);

-- ── policy_passages: one rule per row, company and vector together ──────
-- line is the 1-based line of the rule inside the document, so a citation
-- points a person at the exact rule. PRIMARY KEY (org_id, document_id,
-- line): one company's document owns each line number, and no two
-- passages of one document share a line.
CREATE TABLE policy_passages (
  org_id      text        NOT NULL,
  document_id text        NOT NULL,
  line        integer     NOT NULL,
  content     text        NOT NULL,
  -- 1,024 numbers for bge-m3. NOT NULL, not just tidy: the HNSW index
  -- in 0009 cannot be built on — or written by — a NULL embedding, and
  -- a passage stored without numbers is a passage no search can ever
  -- return. The loader and add_policy_document embed BEFORE inserting.
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  CHECK (line > 0 AND content <> ''),
  -- The document registry must exist first: a passage can never point at
  -- a document another company owns, because org_id is part of the key.
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id)
);

-- The company and the vector on the same row, with the same policy every
-- other business table has: ENABLE turns it on, FORCE holds the table
-- owner to it too, USING filters reads and WITH CHECK refuses writes for
-- any other company. A query with no company set matches nothing.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- RLS never applies to TRUNCATE (book lesson 19.10): the right is simply
-- never granted, exactly as 0006 and 0007 did for their tables.
REVOKE TRUNCATE ON policy_documents FROM PUBLIC, neondb_owner;
REVOKE TRUNCATE ON policy_passages FROM PUBLIC, neondb_owner;

-- ── products: a plain sentence per product, to search by meaning ─────────
-- find_products searches DESCRIPTIONS ("something for keeping vaccines
-- cold"), not names — a name like "Nimbus Cola 1.5L" shares no words
-- with the question, which is the whole reason search by meaning exists.
-- description_embedding is filled later by `npm run embed` (it needs the
-- model, which SQL has no business calling), so it starts NULL — and
-- stays NULL for any product nobody described (test fixtures, a company's
-- own catalogue), which find_products simply skips.
ALTER TABLE products
  ADD COLUMN description text,
  ADD COLUMN description_embedding vector(1024);

-- One plain sentence per SAMPLE product, written here rather than in a
-- loader so a fresh branch has describable products from its first
-- migration. Each sentence is deliberately phrased the way a customer
-- would ask for it ("washes dishes", "spicy snack", "cold drink"), so
-- the question set has something meaningfully matchable.
--
-- The company is set FIRST (see the timing note at the top): this UPDATE
-- writes business rows on a table that already has forced RLS.
SELECT set_config('app.tenant_id', 'demo-stockroom', true);

UPDATE products SET description = CASE sku
  WHEN 'A-100' THEN 'Loose black tea leaves for brewing a strong cup of chai, 500 gram pack.'
  WHEN 'A-101' THEN 'Lighter everyday green tea in a 250 gram box, for a milder cup.'
  WHEN 'B-200' THEN 'Chilled carbonated cola soft drink in a one and a half litre bottle.'
  WHEN 'B-201' THEN 'Sparkling lime-flavoured soda water in a 500 millilitre bottle, good for mixing.'
  WHEN 'C-300' THEN 'Zero-sugar classic cola, one and a half litre bottle, for guests who avoid sugar.'
  WHEN 'D-400' THEN 'Savoury mixed namkeen snack blend of crunchy fried bits, 200 gram pack.'
  WHEN 'D-401' THEN 'Spicy chilli-flavoured potato chips in a 120 gram bag.'
  WHEN 'E-500' THEN 'Lemon dishwashing liquid for washing dishes by hand, 750 millilitre bottle.'
END
WHERE org_id = 'demo-stockroom'
  AND sku IN ('A-100', 'A-101', 'B-200', 'B-201', 'C-300', 'D-400', 'D-401', 'E-500');

-- 8 rows expected. A count check lives in the test suite, not here: a
-- migration that raises an assertion the seed data could one day fail
-- would stop every branch from migrating, and the check belongs where a
-- failing check is cheap (test/retrieval.test.ts).
