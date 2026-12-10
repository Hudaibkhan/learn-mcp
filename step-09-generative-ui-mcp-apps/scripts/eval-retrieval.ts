// scripts/eval-retrieval.ts — npm run eval:retrieval: the fixed question
// set (evals/retrieval.json) run against a real database, reporting the
// two numbers the step's README gates on — found-in-top-three and
// correct abstentions — plus the search-by-words comparison for the
// three product-code questions.
//
//   npm run eval:retrieval                the dev branch, the REAL model
//                                         (bge-m3 over REST, .env.embed)
//   npm run eval:retrieval -- --test      a test database, FORCED test
//                                         embedder — what CI runs: no
//                                         network, identical numbers on
//                                         every machine
//   npm run eval:retrieval -- --no-seed   skip re-loading the policies
//                                         (they were just loaded)
//
// WHAT IT DOES: loads the question set, (re)seeds the policies and
// product descriptions with the chosen embedder so the numbers always
// measure the files on disk, runs every question through the SAME query
// builders the tools ship (scripts/lib/retrieval-eval.ts), then checks
// the floors in evals/retrieval.json — a floor below the measured
// number exits 1, which is how CI fails on a drop.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { SIMILARITY_THRESHOLD } from "../src/search-core.ts";
import { embedProductDescriptions, replaceOrgPolicies } from "./lib/embed-db.ts";
import { nodeEmbedder } from "./lib/embed-node.ts";
import { loadPolicies } from "./lib/policies.ts";
import {
  evaluatePolicyQuestions,
  evaluateProductCodes,
  type PolicyQuestion,
  type ProductCodeQuestion,
} from "./lib/retrieval-eval.ts";

const POLICIES_DIR = path.join(import.meta.dirname, "..", "data", "policies");
const SET_PATH = path.join(import.meta.dirname, "..", "evals", "retrieval.json");

interface QuestionSet {
  questions: PolicyQuestion[];
  productCodeQuestions: ProductCodeQuestion[];
  floors: Record<string, { found: number | null; abstain: number | null }>;
}

function describeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return "(not a valid URL)";
  }
}

async function run(): Promise<void> {
  const useTest = process.argv.includes("--test");
  const useTestEnterprise = process.argv.includes("--test-enterprise");
  const useDev = process.argv.includes("--dev");
  const noSeed = process.argv.includes("--no-seed");

  if ([useTest, useTestEnterprise, useDev].filter(Boolean).length > 1) {
    console.error("--test, --test-enterprise and --dev each pick one database; use one.");
    process.exit(1);
  }

  const urlKey = useTest
    ? "TEST_DATABASE_URL"
    : useTestEnterprise
      ? "TEST_ENTERPRISE_DATABASE_URL"
      : useDev
        ? "DEV_DATABASE_URL"
        : "DATABASE_URL";

  const connectionString = process.env[urlKey];
  if (!connectionString) {
    console.error(
      `${urlKey} is not set.` +
        (urlKey === "DATABASE_URL" || urlKey === "DEV_DATABASE_URL"
          ? "\n  Local: put the URLs in .dev.vars (copy .dev.vars.example)."
          : "\n  Put it in .dev.vars (copy .dev.vars.example)."),
    );
    process.exit(1);
  }

  // Test databases are searched by `npm test` with the test embedder —
  // whatever EMBEDDER says, an eval there must match (src/embed.ts).
  const forceTest = useTest || useTestEnterprise;
  const embedderId = forceTest ? "test" : (process.env.EMBEDDER ?? "workers-ai");
  const threshold = SIMILARITY_THRESHOLD[embedderId];
  if (threshold === undefined) {
    console.error(
      `No threshold for embedder ${JSON.stringify(embedderId)} in src/search-core.ts — ` +
        `refusing to score with a number the tools would not use.`,
    );
    process.exit(1);
  }
  const embed = nodeEmbedder(forceTest);
  const embedderLabel = forceTest ? "test-lexicon-v1" : embedderId;

  const set = JSON.parse(await readFile(SET_PATH, "utf8")) as QuestionSet;
  if (!set.questions?.length || !set.productCodeQuestions) {
    console.error(`${SET_PATH} must hold "questions" and "productCodeQuestions".`);
    process.exit(1);
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("connection error", error.message));
  await client.connect();

  try {
    console.log(
      `\nRetrieval eval — ${describeUrl(connectionString)}  ` +
        `(embedder: ${embedderLabel}, threshold ${threshold.toFixed(3)})`,
    );

    // Seed first (unless told not to): the eval must measure the files
    // on disk under the SAME embedder the questions will be embedded
    // with — a stale database would score a search nobody runs.
    if (!noSeed) {
      const policies = await loadPolicies(POLICIES_DIR);
      const byOrg = new Map<string, typeof policies>();
      for (const file of policies) {
        const list = byOrg.get(file.orgId) ?? [];
        list.push(file);
        byOrg.set(file.orgId, list);
      }
      for (const [orgId, files] of byOrg) {
        await replaceOrgPolicies(client, orgId, files, embed);
      }
      const products = await embedProductDescriptions(client, embed);
      console.log(`Seeded: ${byOrg.size} compan(y/ies), ${products} product description(s).`);
    }

    // ── policy questions ────────────────────────────────────────────────
    const policy = await evaluatePolicyQuestions(client, set.questions, embed, threshold);
    console.log(`\nPolicy questions (${policy.answerable} answerable + ${policy.abstainTotal} off-topic):`);
    for (const outcome of policy.outcomes) {
      const mark = outcome.correct ? "✓" : "✗";
      const where =
        outcome.question.expect === "abstain"
          ? outcome.abstained
            ? "abstained (expected)"
            : `returned ${outcome.returned.length} passage(s) (expected abstain)`
          : outcome.found
            ? `${outcome.question.expect.document}:${outcome.question.expect.line} ` +
              `(sim ${outcome.top1?.similarity.toFixed(3) ?? "—"})`
            : `expected ${outcome.question.expect.document}:${outcome.question.expect.line}, ` +
              `got ${
                outcome.returned.length > 0
                  ? outcome.returned.map((p) => `${p.document}:${p.line}`).join(", ")
                  : "abstain"
              }`;
      console.log(`  ${mark} ${outcome.question.id.padEnd(34)} ${where}`);
    }
    console.log(`  found-in-top-three:   ${policy.found}/${policy.answerable}`);
    console.log(`  correct abstentions:  ${policy.abstainCorrect}/${policy.abstainTotal}`);
    console.log(`  top-1 (ranking only): ${policy.top1}/${policy.answerable}`);

    // ── product codes: meaning vs words vs hybrid ──────────────────────
    const codes = await evaluateProductCodes(client, set.productCodeQuestions, embed);
    console.log(`\nProduct codes (${codes.total} questions, demo-stockroom):`);
    for (const outcome of codes.outcomes) {
      console.log(
        `  ${outcome.hybridHit ? "✓" : "✗"} ${outcome.question.id.padEnd(12)} ` +
          `meaning: ${outcome.semanticSkus.slice(0, 3).join(", ") || "(none)"}   ` +
          `words: ${outcome.keywordSkus.join(", ") || "(none)"}   ` +
          `hybrid: ${outcome.hybridSkus.slice(0, 3).join(", ") || "(none)"}`,
      );
    }
    console.log(
      `  search by meaning: ${codes.semanticHits}/${codes.total}   ` +
        `search by words: ${codes.keywordHits}/${codes.total}   ` +
        `hybrid (shipped): ${codes.hybridHits}/${codes.total}`,
    );
    if (codes.keywordHits > codes.semanticHits) {
      console.log(
        "  → search by words found codes search by meaning missed — the case for hybrid " +
          "search (merge both), which is now shipped and must keep scoring at the top.",
      );
    }
    if (codes.hybridHits < Math.max(codes.semanticHits, codes.keywordHits)) {
      console.log(
        "  → the hybrid lost to one of its halves — the merge (src/search-core.ts rrfMerge) " +
          "regressed; fix it before trusting any product answer.",
      );
    }

    // ── floors ─────────────────────────────────────────────────────────
    const floor = set.floors?.[embedderId];
    if (!floor) {
      console.log(
        `\nNo floor set for embedder "${embedderId}" in evals/retrieval.json — reported only, ` +
          `nothing failed. Add floors.${embedderId} once these numbers look right.`,
      );
      return;
    }
    const failures: string[] = [];
    if (floor.found !== null && policy.found < floor.found) {
      failures.push(`found-in-top-three ${policy.found}/${policy.answerable} < floor ${floor.found}`);
    }
    if (floor.abstain !== null && policy.abstainCorrect < floor.abstain) {
      failures.push(`correct abstentions ${policy.abstainCorrect}/${policy.abstainTotal} < floor ${floor.abstain}`);
    }
    if (failures.length > 0) {
      console.error(`\nFLOOR FAILED for "${embedderId}": ${failures.join("; ")}`);
      process.exit(1);
    }
    console.log(
      `\nFloors for "${embedderId}" (found ≥ ${floor.found ?? "—"}, abstain ≥ ${floor.abstain ?? "—"}): PASS`,
    );
  } finally {
    await client.end().catch(() => {});
  }
}

run().catch((error: unknown) => {
  console.error("Eval failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
