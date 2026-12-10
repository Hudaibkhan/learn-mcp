// The retrieval gate inside `npm test` — the file migration 0008's
// comment points at. It runs the SAME question set and the SAME
// scoring code as `npm run eval:retrieval` (scripts/lib/retrieval-eval.ts),
// with the deterministic test embedder, against the freshly seeded test
// database (vitest's global setup rebuilt it from the migrations and
// embedded the policies before any test ran):
//
//   1. COUNTS FIRST   8 demo products carry a description and an
//                     embedding. A retrieval test that silently ran
//                     over zero rows would pass by measuring nothing —
//                     this is the check that stops that.
//   2. FLOORS         found-in-top-three and correct abstentions at or
//                     above evals/retrieval.json's floors for the test
//                     embedder — a drop fails the suite before a user
//                     sees a wrong citation (book lesson 19.16).
//   3. HYBRID         the shipped merge must not lose to either half
//                     of itself on the product-code questions.
//
// The questions run through queryAsTenant (not a raw connection): every
// statement carries its company as $1, exactly as the tools ship it,
// and row-level security is on behind it — the eval measures retrieval
// quality AND the tenancy filter in the same pass.

import { describe, expect, it } from "vitest";
import setJson from "../evals/retrieval.json";
import { testEmbed } from "../src/embed";
import { SIMILARITY_THRESHOLD } from "../src/search-core";
import { queryAsTenant } from "../src/tenant";
import {
  evaluatePolicyQuestions,
  evaluateProductCodes,
  type PolicyQuestion,
  type ProductCodeQuestion,
  type Queryable,
} from "../scripts/lib/retrieval-eval";

interface QuestionSet {
  questions: PolicyQuestion[];
  productCodeQuestions: ProductCodeQuestion[];
  floors: Record<string, { found: number | null; abstain: number | null }>;
}

// Imported as a module, not read with node:fs: this file runs INSIDE
// the Workers runtime, where fs wants file: URLs it then resolves as
// POSIX paths (broken for Windows drive letters) — while Vite turns a
// JSON import into plain JS at transform time, on every platform. The
// cast is because TypeScript widens JSON's strings to `string` and the
// evaluator needs the "abstain" literal.
const SET: QuestionSet = setJson as QuestionSet;

// One adapter for every question: the company rides in $1 (the builders'
// first parameter), so each query routes to its own tenant context —
// always the SHARED test database, where both eval companies live.
// queryAsTenant sets the company before the row is read, the same path
// the tools take.
const client: Queryable = {
  query: <T,>(sql: string, params?: unknown[]) =>
    queryAsTenant(String(params?.[0]), sql, params ?? [], "HYPERDRIVE").then((result) => ({
      rows: result.rows as T[],
    })),
};

// The eval numbers are deterministic (test embedder, fixed files), but
// each question opens its own connection to Neon over the WAN — give
// the suite a real budget instead of racing vitest's 5s default.
const TIMEOUT = 90_000;

describe("retrieval: the question set that gates the build", () => {
  it(
    "counts what it is about to measure: 8 described, embedded products",
    async () => {
      const counts = await client.query<{ total: string; embedded: string }>(
        `SELECT count(*) FILTER (WHERE description IS NOT NULL)::text AS total,
                count(description_embedding)::text AS embedded
           FROM products WHERE org_id = $1`,
        ["demo-stockroom"],
      );
      expect(counts.rows[0]!.total, "products lost their descriptions").toBe("8");
      expect(counts.rows[0]!.embedded, "run npm run embed — embeddings are missing").toBe("8");

      const passages = await client.query<{ passages: string }>(
        `SELECT count(*)::text AS passages FROM policy_passages WHERE org_id = $1`,
        ["demo-stockroom"],
      );
      expect(passages.rows[0]!.passages, "policies were not seeded").toBe("18");
    },
    TIMEOUT,
  );

  it(
    "meets the floors: found-in-top-three and correct abstentions",
    async () => {
      const floor = SET.floors.test;
      expect(typeof floor?.found, "evals/retrieval.json must set floors.test.found — the gate is the point").toBe("number");
      expect(typeof floor?.abstain, "evals/retrieval.json must set floors.test.abstain — the gate is the point").toBe("number");

      const summary = await evaluatePolicyQuestions(
        client,
        SET.questions,
        (texts) => testEmbed(texts),
        SIMILARITY_THRESHOLD.test!,
      );

      // Reported next to the assertions: on a failure these lines say
      // WHICH question broke, without rerunning anything.
      for (const outcome of summary.outcomes) {
        if (!outcome.correct) {
          console.error(
            `  ✗ ${outcome.question.id}: expected ${
              outcome.question.expect === "abstain"
                ? "abstain"
                : `${outcome.question.expect.document}:${outcome.question.expect.line}`
            }, got ${
              outcome.returned.map((p) => `${p.document}:${p.line}`).join(", ") || "abstain"
            } (top1 sim ${outcome.top1?.similarity ?? "—"})`,
          );
        }
      }

      expect(summary.found, "found-in-top-three dropped").toBeGreaterThanOrEqual(floor!.found!);
      expect(summary.abstainCorrect, "correct abstentions dropped").toBeGreaterThanOrEqual(
        floor!.abstain!,
      );
      expect(summary.answerable).toBe(10);
      expect(summary.abstainTotal).toBe(2);
    },
    TIMEOUT,
  );

  it(
    "keeps hybrid at least as good as either half on product codes",
    async () => {
      const codes = await evaluateProductCodes(
        client,
        SET.productCodeQuestions,
        (texts) => testEmbed(texts),
      );
      // Search by words is exact matching: it must find every code, or
      // the keyword half itself is broken.
      expect(codes.keywordHits, "search by words missed an exact code").toBe(codes.total);
      // The shipped merge must never score below its own halves — that
      // is the regression the eval's hybrid column watches for.
      expect(codes.hybridHits, "the hybrid lost to one of its halves").toBeGreaterThanOrEqual(
        Math.max(codes.semanticHits, codes.keywordHits),
      );
      expect(codes.hybridHits, "the shipped find_products must find every code").toBe(codes.total);
    },
    TIMEOUT,
  );
});
