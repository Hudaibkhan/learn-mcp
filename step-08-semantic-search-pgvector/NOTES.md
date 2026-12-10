# Step 08 — NOTES

**Live `/mcp` URL:** https://learn-mcp-step-08.hudaib.workers.dev/mcp

## What was built

- pgvector semantic search on Neon (bge-m3, 1,024 dimensions) behind two tools:
  `search_sales_policy` (top-3, cites document + line, abstains below the
  threshold) and `find_products` (hybrid: meaning + words merged with RRF).
- `add_policy_document` (admin/owner only): one numbered rule = one passage,
  embedded and replaced in a single transaction.
- Threshold is a server-side constant per embedder, never a tool input:
  **0.500 for workers-ai (the deployed model), 0.300 for the test embedder.**

## Retrieval eval (`evals/retrieval.json`, 12 policy + 3 product-code questions)

| Embedder | found-in-top-three | correct abstentions | top-1 | hybrid product codes | floors |
| --- | --- | --- | --- | --- | --- |
| workers-ai (bge-m3, real) | **10/10** | **2/2** | 10/10 | 3/3 | PASS (≥10, ≥2) |
| test-lexicon-v1 (deterministic, CI) | **10/10** | **2/2** | 9/10 | 3/3 | PASS (≥10, ≥2) |

- Product codes: search-by-words 3/3 vs search-by-meaning 1/3 (real model) —
  the measurement that justified shipping the hybrid merge.
- CI: `.github/workflows/step-08-retrieval.yml` runs the test-embedder eval
  and fails if either floor drops (needs the repo secrets
  `TEST_DATABASE_URL`, `TEST_ENTERPRISE_DATABASE_URL` and
  `CONNECTOR_PASSWORD`).

## Tests

- `npm test`: **165/165 passed** (15 files), including the cross-tenant suite
  and `test/search.test.ts`'s "never returns another company's passage".
- `npm run typecheck`: green.
- (One earlier run showed 37 failures — two full test runs had been started
  at the same time and the second one's `db:migrate:fresh` dropped the schema
  under the first. A clean single run passes fully.)

## EXPLAIN + index (migration `0009_vector_indexes.sql`)

- Before: seq scan over the passages heap + top-N heapsort (the planner is
  right to ignore the index at ~39 rows — it is cheaper).
- After (`SET enable_seqscan = off`): `Index Scan using
  policy_passages_embedding_hnsw`, no Sort node — the graph walk produces the
  distance order itself. Applied to shared, enterprise, dev and both test DBs.
- Storage measured: vector = 1024 × 4 bytes ≈ **4.1 kB per passage** (heap);
  HNSW index ≈ **8 kB per vector** (312 kB at 39 rows). So roughly
  **~12 MB per 1,000 passages** (vectors + index), and query time grows with
  the log of the table, not the table itself.

## Deploy

- Worker `learn-mcp-step-08` → https://learn-mcp-step-08.hudaib.workers.dev
- Two Hyperdrive configs created fresh for this step (caching **disabled**,
  direct Neon endpoints as `learn_mcp_connector`):
  `learn-mcp-step-08-db` (shared branch) and `learn-mcp-step-08-db-enterprise`
  — the copied step-07 ids were replaced, so this Worker never reaches
  another step's database.
- Secrets set on the Worker: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`.
- D1 auth migrations applied remotely.

## End-to-end smoke against the deployed server (script run, then deleted)

1. sign-up → org created (remote D1),
2. OAuth 2.1 code flow with PKCE + `resource` (RFC 8707) → JWT access token
   carrying `org_id`,
3. `initialize` 200 → `tools/list` 15 tools,
4. `search_sales_policy` on the empty new company → honest abstain
   ("no policy documents loaded"),
5. `add_policy_document` → 2 passages embedded by the real bge-m3 binding,
6. `search_sales_policy` → **cites `smoke-policy` line 1, similarity 0.829**
   (threshold 0.500).

## Still to do (learner)

- Connect it in **claude.ai/Claude Desktop** and **ChatGPT** (custom MCP
  server) and save `claude.png` / `chatgpt.png` in this folder — a cited
  answer and an abstention in each.
- Record the **project defence** video and paste its link below.
- Add the two GitHub secrets for CI (`TEST_DATABASE_URL`,
  `TEST_ENTERPRISE_DATABASE_URL`).
- Commit in GitHub Desktop, tag `step-08-done`, push, submit via the form.

**Defence video:** https://drive.google.com/file/d/1RRnex__WkyKzWDxoujeGvSFo3CWB6Fvb/view?usp=drive_link

## Reflection

- **What I learned:** How semantic search actually works end to end: the same
  model must embed the question and the passages (bge-m3, 1,024 numbers) or
  every similarity number means nothing, a threshold turns "nearest row" into
  an honest abstain, and the eval must run the exact SQL the tools ship —
  that's why `retrieval-eval.ts` imports from `src/search-core.ts` instead of
  writing its own query.
- **What was hard and how I got past it:** The deployed server kept rejecting
  my OAuth token with "no token payload". Instead of guessing I read the
  dependency's source (better-auth's oauth-provider) and found the token
  request must carry the RFC 8707 `resource` parameter — without it the server
  issues an opaque token, not a JWT. Second hard part: 37 test failures that
  looked like code bugs but were two full test runs started at the same time,
  where the second run's `migrate:fresh` dropped the schema under the first —
  the lesson was to run one suite at a time and read the actual error before
  blaming the code.
- **Next on my own:** How HNSW parameters (`m`, `ef_construction`,
  `ef_search`) trade memory and speed for recall — I'll learn it from the
  [pgvector README](https://github.com/pgvector/pgvector) and
  [Neon's pgvector docs](https://neon.com/docs/extensions/pgvector), by
  rebuilding the step-08 index with different settings and measuring recall
  myself.
