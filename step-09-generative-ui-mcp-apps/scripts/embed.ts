// scripts/embed.ts — turns the policy files on disk into indexed rows:
//
//   npm run embed              both tenant databases (DATABASE_URL +
//                              ENTERPRISE_DATABASE_URL), real model
//   npm run embed -- --dev     the local dev branch only
//   npm run embed -- --status  counts only, no writes
//   npm run embed -- --test    a test database — FORCES the test embedder,
//                              because `npm test` searches those databases
//                              with test-lexicon-v1, and a workers-ai
//                              vector in them would be a second coordinate
//                              system (book lesson 19.14)
//
// WHAT IT DOES, per target database:
//   1. reads data/policies/<orgId>/*.md — one numbered rule = one passage
//   2. embeds every passage (bge-m3 over REST, token from .env.embed —
//      or the deterministic test embedder, scripts/lib/embed-node.ts)
//   3. REPLACES each company's passages in one transaction (never a
//      duplicate, never an orphan), via scripts/lib/embed-db.ts — the
//      SAME code the test fixtures use
//   4. re-embeds EVERY product description, so one run leaves the whole
//      database on ONE embedder
//
// WHY A SCRIPT AND NOT A TOOL: a bulk load needs a long-lived connection
// and files on disk; a request-scoped Worker has neither. The Worker's
// add_policy_document tool embeds single documents at request time with
// the same src/embed.ts, so both paths produce the same vectors.

import path from "node:path";
import { Client } from "pg";
import { embedProductDescriptions, replaceOrgPolicies } from "./lib/embed-db.ts";
import { nodeEmbedder } from "./lib/embed-node.ts";
import { loadPolicies } from "./lib/policies.ts";

const POLICIES_DIR = path.join(import.meta.dirname, "..", "data", "policies");

// Host + database only — never the password that rides in the URL.
function describeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return "(not a valid URL)";
  }
}

async function run(): Promise<void> {
  const statusOnly = process.argv.includes("--status");
  const useTest = process.argv.includes("--test");
  const useTestEnterprise = process.argv.includes("--test-enterprise");
  const useDev = process.argv.includes("--dev");

  if ([useTest, useTestEnterprise, useDev].filter(Boolean).length > 1) {
    console.error("--test, --test-enterprise and --dev each pick one database; use one.");
    process.exit(1);
  }

  const singleKey = useTest
    ? "TEST_DATABASE_URL"
    : useTestEnterprise
      ? "TEST_ENTERPRISE_DATABASE_URL"
      : useDev
        ? "DEV_DATABASE_URL"
        : "DATABASE_URL";
  // Default: every tenant database, like db:migrate:all — a company's
  // policies must exist wherever the router might send it. A missing URL
  // is an error, not a skip.
  const urlKeys =
    useTest || useTestEnterprise || useDev
      ? [singleKey]
      : ["DATABASE_URL", "ENTERPRISE_DATABASE_URL"];
  // Test databases are searched by `npm test` with the test embedder —
  // whatever EMBEDDER says, those targets must be loaded to match.
  const forceTest = useTest || useTestEnterprise;

  const policies = await loadPolicies(POLICIES_DIR);
  if (policies.length === 0) {
    console.error(`No policy companies found under ${POLICIES_DIR}.`);
    process.exit(1);
  }

  // Group the files by company once: each company is loaded in ONE
  // transaction per database (replaceOrgPolicies), and the embeddings
  // are computed inside that call before the transaction opens.
  const byOrg = new Map<string, typeof policies>();
  for (const file of policies) {
    const list = byOrg.get(file.orgId) ?? [];
    list.push(file);
    byOrg.set(file.orgId, list);
  }

  const embed = nodeEmbedder(forceTest);
  const embedderId = forceTest ? "test-lexicon-v1" : (process.env.EMBEDDER ?? "workers-ai");

  for (const urlKey of urlKeys) {
    const connectionString = process.env[urlKey];
    if (!connectionString) {
      console.error(
        `${urlKey} is not set.\n` +
          (urlKey === "ENTERPRISE_DATABASE_URL"
            ? "  Put ENTERPRISE_DATABASE_URL in .dev.vars next to DATABASE_URL."
            : "  Local: put the URLs in .dev.vars (copy .dev.vars.example)."),
      );
      process.exit(1);
    }

    const client = new Client({ connectionString });
    client.on("error", (error) => console.error("connection error", error.message));
    try {
      await client.connect();
      console.log(`\nTarget: ${describeUrl(connectionString)}  (embedder: ${embedderId})`);

      if (statusOnly) {
        const passages = await client.query<{ org_id: string; documents: string; passages: string }>(
          `SELECT org_id, count(DISTINCT document_id)::text AS documents,
                  count(*)::text AS passages
             FROM policy_passages GROUP BY org_id ORDER BY org_id`,
        );
        const products = await client.query<{ total: string; embedded: string }>(
          `SELECT count(*)::text AS total, count(description_embedding)::text AS embedded
             FROM products WHERE description IS NOT NULL`,
        );
        for (const row of passages.rows) {
          console.log(`  ${row.org_id}: ${row.passages} passage(s) in ${row.documents} document(s)`);
        }
        const product = products.rows[0]!;
        console.log(`  products with a description: ${product.embedded}/${product.total} embedded`);
        if (passages.rows.length === 0) console.log("  (no passages yet — run npm run embed)");
        continue;
      }

      for (const [orgId, files] of byOrg) {
        const written = await replaceOrgPolicies(client, orgId, files, embed);
        for (const { documentId, passages } of written) {
          console.log(`  ${orgId}: ${documentId}.md → ${passages} passage(s)`);
        }
      }

      const productCount = await embedProductDescriptions(client, embed);
      console.log(
        productCount > 0
          ? `  products: ${productCount} description(s) embedded`
          : "  products: none with a description (nothing to embed)",
      );
    } finally {
      await client.end().catch(() => {});
    }
  }

  console.log(
    statusOnly ? "\nStatus only — nothing was written." : `\nDone with embedder "${embedderId}".`,
  );
}

// The token file is optional to Node (the test embedder needs neither
// token), but when the real model is selected its absence must be a
// clear message, which embed-node.ts already raises per call.
run().catch((error: unknown) => {
  console.error("Embed failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
