// scripts/lib/retrieval-eval.ts — scores the retrieval question set
// (evals/retrieval.json) against a live database. Pure measurement: no
// thresholds of its own, no seeding, no process exits — callers decide
// what a number means (scripts/eval-retrieval.ts prints and gates,
// test/retrieval.test.ts asserts).
//
// WHY THE SAME BUILDERS: every semantic query here is built by
// src/search-core.ts — the exact SQL the shipped tools run. An eval
// with its own SQL would measure a search nobody ships (book lesson
// 19.16).
//
// THE TWO METRICS the step's README names:
//   found-in-top-three   the expected document+line is among the
//                        passages the tool would RETURN (after the
//                        threshold — the shipped behaviour)
//   correct abstentions  an off-topic question returns no passages
// Top-1 (the nearest passage, before the threshold) is reported as a
// diagnostic: it separates "the ranking is wrong" from "the threshold
// is wrong", which is what threshold tuning needs to know.

import { toVectorLiteral } from "../../src/embed.ts";
import {
  buildFindProductsQuery,
  buildKeywordProductsQuery,
  buildSearchPolicyQuery,
  extractSkuToken,
  PRODUCT_LIMIT,
  round3,
  rrfMerge,
} from "../../src/search-core.ts";
import type { EmbedFn } from "./embed-node.ts";

/**
 * The one thing the evaluators need from a database. A pg Client
 * satisfies it (the eval CLI passes one straight in); the vitest gate
 * wraps queryAsTenant in the same shape, so both run the identical
 * scoring code.
 */
export interface Queryable {
  query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}

export type PolicyExpectation = { document: string; line: number } | "abstain";

export interface PolicyQuestion {
  id: string;
  org: string;
  query: string;
  expect: PolicyExpectation;
}

export interface ProductCodeQuestion {
  id: string;
  org: string;
  query: string;
  expectSku: string;
}

export interface PassageHit {
  document: string;
  line: number;
  similarity: number;
}

export interface PolicyOutcome {
  question: PolicyQuestion;
  /** The nearest passage, BEFORE the threshold — ranking quality. */
  top1: PassageHit | null;
  /** What the tool returns: top passages at or above the threshold. */
  returned: PassageHit[];
  /** Expected citation among `returned` (false for abstain questions). */
  found: boolean;
  abstained: boolean;
  /** found for answerable questions; abstained for abstain questions. */
  correct: boolean;
}

export interface PolicyEvalSummary {
  answerable: number;
  found: number;
  top1: number;
  abstainTotal: number;
  abstainCorrect: number;
  outcomes: PolicyOutcome[];
}

/**
 * Run every policy question against one database with one embedder.
 * Each question is embedded first (never inside an open transaction —
 * there is none here: one query per question, the same statements the
 * tools prepare with forTenant).
 */
export async function evaluatePolicyQuestions(
  client: Queryable,
  questions: readonly PolicyQuestion[],
  embed: EmbedFn,
  threshold: number,
): Promise<PolicyEvalSummary> {
  const outcomes: PolicyOutcome[] = [];

  for (const question of questions) {
    const [vector] = await embed([question.query]);
    const { sql, params } = buildSearchPolicyQuery(question.org, toVectorLiteral(vector!));
    const result = await client.query<{
      document_id: string;
      line: number;
      similarity: number;
    }>(sql, params);

    const nearest = result.rows.map((row) => ({
      document: row.document_id,
      line: Number(row.line),
      similarity: round3(Number(row.similarity)),
    }));
    const returned = nearest.filter((row) => row.similarity >= threshold);

    const isAbstain = question.expect === "abstain";
    const found = isAbstain
      ? false
      : returned.some(
          (row) =>
            row.document === (question.expect as { document: string }).document &&
            row.line === (question.expect as { line: number }).line,
        );
    const abstained = returned.length === 0;

    outcomes.push({
      question,
      top1: nearest[0] ?? null,
      returned,
      found,
      abstained,
      correct: isAbstain ? abstained : found,
    });
  }

  const answerable = outcomes.filter((o) => o.question.expect !== "abstain");
  const abstainQuestions = outcomes.filter((o) => o.question.expect === "abstain");
  return {
    answerable: answerable.length,
    found: answerable.filter((o) => o.found).length,
    top1: answerable.filter(
      (o) =>
        o.top1 !== null &&
        o.question.expect !== "abstain" &&
        o.top1.document === (o.question.expect as { document: string }).document &&
        o.top1.line === (o.question.expect as { line: number }).line,
    ).length,
    abstainTotal: abstainQuestions.length,
    abstainCorrect: abstainQuestions.filter((o) => o.abstained).length,
    outcomes,
  };
}

export interface ProductCodeOutcome {
  question: ProductCodeQuestion;
  semanticSkus: string[];
  keywordSkus: string[];
  /** What the shipped hybrid find_products returns (same rrfMerge, same limit). */
  hybridSkus: string[];
  semanticHit: boolean;
  keywordHit: boolean;
  hybridHit: boolean;
}

export interface ProductCodeSummary {
  total: number;
  semanticHits: number;
  keywordHits: number;
  hybridHits: number;
  outcomes: ProductCodeOutcome[];
}

/**
 * Search by words, the baseline the book compares against: the code
 * token (extractSkuToken — the SAME function the tool uses to decide
 * whether to run this query at all), matched as a substring of sku,
 * name or description — what Postgres gives you with no model at all.
 * Exact-sku rows sort first.
 */
export async function keywordProductSearch(
  client: Queryable,
  orgId: string,
  term: string,
  limit: number = PRODUCT_LIMIT,
): Promise<string[]> {
  const { sql, params } = buildKeywordProductsQuery(orgId, term, limit);
  const result = await client.query<{ sku: string }>(sql, params);
  return result.rows.map((row) => row.sku);
}

/**
 * The three product-code questions measured three ways:
 *   meaning  the pure-semantic find_products query (the baseline)
 *   words    extractSkuToken + ILIKE, no model at all
 *   hybrid   rrfMerge(meaning, words) — EXACTLY what the shipped tool
 *            returns, same merge function, same PRODUCT_LIMIT
 * The README keeps hybrid only if these numbers show it helps; once it
 * shipped, the hybrid column is the one that must stay at the top.
 */
export async function evaluateProductCodes(
  client: Queryable,
  questions: readonly ProductCodeQuestion[],
  embed: EmbedFn,
): Promise<ProductCodeSummary> {
  const outcomes: ProductCodeOutcome[] = [];

  for (const question of questions) {
    const [vector] = await embed([question.query]);
    const { sql, params } = buildFindProductsQuery(question.org, toVectorLiteral(vector!));
    const semantic = await client.query<{ sku: string }>(sql, params);
    const semanticSkus = semantic.rows.map((row) => row.sku);

    const token = extractSkuToken(question.query);
    const keywordSkus = token ? await keywordProductSearch(client, question.org, token) : [];

    const hybridSkus = rrfMerge(semanticSkus, keywordSkus)
      .map((row) => row.sku)
      .slice(0, PRODUCT_LIMIT);

    outcomes.push({
      question,
      semanticSkus,
      keywordSkus,
      hybridSkus,
      semanticHit: semanticSkus.includes(question.expectSku),
      keywordHit: keywordSkus.includes(question.expectSku),
      hybridHit: hybridSkus.includes(question.expectSku),
    });
  }

  return {
    total: outcomes.length,
    semanticHits: outcomes.filter((o) => o.semanticHit).length,
    keywordHits: outcomes.filter((o) => o.keywordHit).length,
    hybridHits: outcomes.filter((o) => o.hybridHit).length,
    outcomes,
  };
}
