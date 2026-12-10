// src/search-core.ts — the PURE half of search by meaning: thresholds,
// limits and the two query builders. No imports, no bindings, no
// environment — which is exactly why it has its own file:
//
//   src/search.ts           the Worker tools (embeds, transactions)
//   scripts/eval-retrieval  the eval CLI runs the SAME builders on Node
//   test/retrieval.test.ts  the same builders under the test embedder
//
// One copy of the SQL means the eval measures the query the tools
// actually run — a second copy would let the eval pass on SQL nobody
// ships (book lesson 19.16: the question set must test the real thing).

// The lowest similarity a search accepts, per embedder. Similarity is
// only meaningful within one model's coordinate system (src/embed.ts),
// so each embedder carries its own number: 0.5 is the starting point
// for bge-m3, 0.3 for the deterministic test embedder. Both are tuned
// against evals/retrieval.json (found-in-top-three vs correct
// abstentions) — never by feel alone.
export const SIMILARITY_THRESHOLD: Record<string, number> = {
  "workers-ai": 0.5,
  test: 0.3,
};

// How many rows each search returns — the size of what lands in the
// model's context on every call.
export const POLICY_LIMIT = 3;
export const PRODUCT_LIMIT = 5;

// Cosine similarity comes back as a distance (1 = opposite, 0 = same
// direction): 1 - distance is the similarity a human reads.
export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

// The code-shaped token in the user's words ("A-100" in "Which product
// is A-100?"). Search by meaning cannot see codes — they are arbitrary
// labels, not meaning (the eval proves it: 2/3 vs 3/3) — so the hybrid
// find_products runs search by words ONLY when the question carries one
// of these, and costs nothing extra otherwise.
export function extractSkuToken(query: string): string | null {
  const match = query.match(/[A-Za-z]+-\d+/);
  return match ? match[0] : null;
}

// Reciprocal Rank Fusion (book lesson 19.14's "merge"): each list
// contributes 1/(k + rank) per row; k=60 is the paper's constant and
// keeps rank 1 from drowning the rest. Ties — a row that is rank 1 in
// ONE list and absent from the other — are broken in favour of the
// WORD match: the code is what the user typed, so an exact hit on it
// outranks a merely close description.
export const RRF_K = 60;

export interface RankedListRow {
  sku: string;
  /** Position in the semantic list (1-based), null when not in it. */
  semanticRank: number | null;
  /** Position in the keyword list (1-based), null when not in it. */
  keywordRank: number | null;
  rrfScore: number;
}

/**
 * Merge the semantic and keyword lists into one ranking. Pure and
 * shared: the tool (src/search.ts) and the eval (retrieval-eval.ts)
 * score the SAME fusion, so the eval measures the shipped merge.
 */
export function rrfMerge(
  semantic: readonly string[],
  keyword: readonly string[],
): RankedListRow[] {
  const merged = new Map<string, RankedListRow>();
  const contribute = (sku: string, rank: number, side: "semanticRank" | "keywordRank"): void => {
    const row =
      merged.get(sku) ??
      ({ sku, semanticRank: null, keywordRank: null, rrfScore: 0 } satisfies RankedListRow);
    row[side] = rank;
    row.rrfScore += 1 / (RRF_K + rank);
    merged.set(sku, row);
  };
  semantic.forEach((sku, index) => contribute(sku, index + 1, "semanticRank"));
  keyword.forEach((sku, index) => contribute(sku, index + 1, "keywordRank"));

  return [...merged.values()].sort(
    (a, b) =>
      b.rrfScore - a.rrfScore ||
      (a.keywordRank ?? Number.MAX_SAFE_INTEGER) - (b.keywordRank ?? Number.MAX_SAFE_INTEGER) ||
      (a.semanticRank ?? Number.MAX_SAFE_INTEGER) - (b.semanticRank ?? Number.MAX_SAFE_INTEGER),
  );
}

// ── query builders ─────────────────────────────────────────────────────────
// Validated input in, { sql, params } out. The tools run these inside
// forTenant (the company is set by the verified token before a row is
// read); the eval runs them with the company passed as $1 — same shape,
// so what the eval measures is what the tool ships.

export function buildSearchPolicyQuery(
  orgId: string,
  vectorLiteral: string,
  limit: number = POLICY_LIMIT,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [orgId, vectorLiteral, limit];
  const sql = `SELECT p.document_id,
                      d.title,
                      p.line,
                      p.content,
                      (1 - (p.embedding <=> $2::vector))::float8 AS similarity
                 FROM policy_passages p
                 JOIN policy_documents d
                   ON d.org_id = p.org_id AND d.document_id = p.document_id
                WHERE p.org_id = $1
                ORDER BY p.embedding <=> $2::vector
                LIMIT $3`;
  return { sql, params };
}

export function buildFindProductsQuery(
  orgId: string,
  vectorLiteral: string,
  limit: number = PRODUCT_LIMIT,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [orgId, vectorLiteral, limit];
  const sql = `SELECT p.sku,
                      p.name,
                      p.category_name,
                      (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
                 FROM products p
                WHERE p.org_id = $1
                  AND p.description_embedding IS NOT NULL
                ORDER BY p.description_embedding <=> $2::vector
                LIMIT $3`;
  return { sql, params };
}

// Search by WORDS: the code token against sku, name and description —
// what Postgres gives you with no model at all, and the half of the
// hybrid find_products. Exact-sku rows sort first (a query for "A-100"
// that matches a description mentioning A-100 elsewhere still wants
// A-100 on top). No embedding is involved, so rows found only this way
// carry no similarity — the tool reports null for them.
export function buildKeywordProductsQuery(
  orgId: string,
  term: string,
  limit: number = PRODUCT_LIMIT,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [orgId, `%${term}%`, term, limit];
  const sql = `SELECT p.sku,
                      p.name,
                      p.category_name
                 FROM products p
                WHERE p.org_id = $1
                  AND (p.sku ILIKE $2 OR p.name ILIKE $2 OR p.description ILIKE $2)
                ORDER BY (p.sku = $3) DESC, p.sku
                LIMIT $4`;
  return { sql, params };
}
