// Search by meaning (step 8): search_sales_policy and find_products.
//
// THE RULE of this module is the one orders.ts and sales.ts were built
// on: the model never writes SQL, and the company is never an argument.
// Both tools embed the QUESTION, then run one fixed nearest-neighbour
// query inside the step 6 tenant transaction (forTenant sets the company
// from the VERIFIED token before a single row is read) — so row-level
// security and the org filter stand in front of every passage and every
// product, and a dedicated-tier company reaches its own database through
// the same code (step 7's router decides, this file never learns which).
//
// CITE OR ABSTAIN (book lesson 19.15): the nearest passage is not
// automatically the right one. Below SIMILARITY_THRESHOLD the search
// returns NO passages, abstained: true, and a message telling the model
// to say plainly that the policies don't cover the question — a confident
// wrong citation (a discount that wasn't allowed) costs a client real
// money, and "the policies don't cover this" never does.
//
// THE THRESHOLD IS PER EMBEDDER on purpose: similarity is only meaningful
// within one model's coordinate system, and the two embedders in this
// step spread their numbers differently (src/embed.ts). 0.5 is the
// starting point for bge-m3, 0.3 for the deterministic test embedder —
// tuned against evals/retrieval.json, never by feel alone.

import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { embed, toVectorLiteral } from "./embed";
import type { TenantContext } from "./identity";
import { forTenant } from "./tenant";
import { requireCaller, toolError } from "./toolkit";

// The pure half — per-embedder threshold, limits and the two query
// builders — lives in search-core.ts with no imports at all, so the
// eval CLI and the retrieval test run the exact SQL these tools ship.
// Re-exported here for callers that reach it through this module.
import {
  buildFindProductsQuery,
  buildKeywordProductsQuery,
  buildSearchPolicyQuery,
  extractSkuToken,
  PRODUCT_LIMIT,
  round3,
  rrfMerge,
  SIMILARITY_THRESHOLD,
} from "./search-core";
export { buildFindProductsQuery, buildSearchPolicyQuery, round3, SIMILARITY_THRESHOLD } from "./search-core";

// One place that knows how to embed a question and turn a config mistake
// into a recoverable tool error instead of an exception.
async function embedQuestion(
  question: string,
): Promise<{ vector: number[] } | { error: string }> {
  const threshold = SIMILARITY_THRESHOLD[env.EMBEDDER];
  if (threshold === undefined) {
    return {
      error:
        `EMBEDDER must be "workers-ai" or "test" (got ${JSON.stringify(env.EMBEDDER)}). ` +
        `Refusing to search: a question embedded by a different model than the stored ` +
        `passages is a different coordinate system, and every similarity would be noise.`,
    };
  }
  try {
    const [vector] = await embed(env, [question]);
    return { vector: vector! };
  } catch (error) {
    return {
      error:
        `Could not embed the question (${error instanceof Error ? error.message : "unknown error"}). ` +
        `The embedding model may be briefly unavailable — try again.`,
    };
  }
}

export function registerSearchTools(
  server: McpServer,
  identity: TenantContext | undefined,
): void {
  // ── search_sales_policy (READ) ───────────────────────────────────────────
  // The company's OWN policy documents, by meaning: up to three passages
  // with document, line and similarity — or an honest abstention.
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Search THIS company's sales policies by MEANING (not exact words): returns up to 3 passages, each with its document, line number, similarity and text, so you can cite where every answer came from (for example \"discounts, line 3\"). When nothing is close enough it returns abstained: true with a message — pass that message on and say plainly the company's policies don't cover the question; never answer a policy question from memory and never cite a passage the search did not return. Use for discount, returns, credit or any \"what is our policy on…\" question.",
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .max(500)
          .describe("The policy question, in the user's own words."),
      }),
      outputSchema: z.object({
        passages: z
          .array(
            z.object({
              document: z.string().describe("Document id, e.g. \"discounts\"."),
              title: z.string().describe("The document's heading, e.g. \"Discount policy\"."),
              line: z.number().int().describe("1-based line of the rule inside the document."),
              content: z.string().describe("The rule's text — quote it when you cite it."),
              similarity: z
                .number()
                .describe("0 to 1; higher means closer to the question."),
            }),
          )
          .describe("Cited passages, closest first; empty when abstained."),
        count: z.number().int().describe("Passages returned (0 when abstained)."),
        abstained: z
          .boolean()
          .describe("True when nothing was close enough — no passages, say the policies don't cover it."),
        threshold: z.number().describe("The lowest similarity this search accepts."),
        message: z.string().describe("What to tell the user (citation guidance or the abstention)."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // The question is embedded BEFORE the transaction opens: a model
      // call over the network must never hold a database connection open
      // while it waits (the same rule as scripts/lib/embed-db.ts).
      const embedded = await embedQuestion(query);
      if ("error" in embedded) return toolError(embedded.error);
      const threshold = SIMILARITY_THRESHOLD[env.EMBEDDER]!;

      const { sql, params } = buildSearchPolicyQuery(
        who.orgId,
        toVectorLiteral(embedded.vector),
      );

      try {
        const result = await forTenant(who, (client) =>
          client.query<{
            document_id: string;
            title: string;
            line: number;
            content: string;
            similarity: number;
          }>(sql, params),
        );

        const nearest = result.rows.map((row) => ({
          document: row.document_id,
          title: row.title,
          line: Number(row.line),
          content: row.content,
          similarity: round3(Number(row.similarity)),
        }));
        const passages = nearest.filter((row) => row.similarity >= threshold);

        if (passages.length === 0) {
          const best = nearest[0];
          const message =
            nearest.length === 0
              ? "This company has no policy documents loaded, so there is nothing to search. " +
                "Tell the user the policies don't cover this yet — an admin can add documents with add_policy_document."
              : `Nothing in this company's policies is close enough to the question ` +
                `(best similarity ${best ? best.similarity.toFixed(3) : "0.000"}, threshold ${threshold.toFixed(3)}). ` +
                `Tell the user plainly that the company's policies don't cover this question — ` +
                `do NOT answer from memory, and do NOT cite the nearest passage as if it did.`;
          return {
            content: [{ type: "text", text: message }],
            structuredContent: { passages: [], count: 0, abstained: true, threshold, message },
          };
        }

        const message =
          `${passages.length} passage(s) at or above the similarity threshold ${threshold.toFixed(3)} — ` +
          `answer from these and cite the document and line you used; if none of them actually ` +
          `answers the question, say the policies don't cover it rather than stretching one.`;
        const summary =
          `${message}\n${passages
            .map(
              (row, index) =>
                `${index + 1}. ${row.document}, line ${row.line} — ${row.title} ` +
                `(similarity ${row.similarity.toFixed(3)})\n   ${row.content}`,
            )
            .join("\n")}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { passages, count: passages.length, abstained: false, threshold, message },
        };
      } catch (error) {
        return toolError(
          `Could not search the policies (${error instanceof Error ? error.message : "unknown error"}). Try again.`,
        );
      }
    },
  );

  // ── find_products (READ) ─────────────────────────────────────────────────
  // Products by meaning, from their descriptions — "something for keeping
  // vaccines cold" finds the chilled drink even though the words differ.
  //
  // HYBRID (added because the question set proved it helps): meaning
  // scored 2/3 on evals/retrieval.json's product-code questions while
  // words scored 3/3 — codes are arbitrary labels, not meaning. So when
  // the query carries a code-shaped token ("A-100"), the SAME call also
  // runs the words query and merges both lists with reciprocal rank
  // fusion (search-core.ts, k=60). No code in the question → one query,
  // exactly the cost of the pure-semantic tool. Rows found only by
  // words carry similarity null: there is no vector behind them, and
  // inventing a number would be a lie the model might rank by.
  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Find THIS company's products, hybrid: by MEANING from their descriptions (ask the way a customer would — \"something for keeping vaccines cold\", \"a spicy snack\"), and by WORDS when the question carries a code like \"A-100\" (an exact code match is merged in and usually ranks first). Returns up to 5 products with sku, name, category, how they were found (meaning / words / both) and similarity (0-1 for meaning matches, null for a words-only match). Use the sku and name to cite what you recommend; treat a low similarity (under about 0.5) as a weak match and say so. Products with no description cannot be found by meaning; a code nobody stocks returns nothing.",
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .max(500)
          .describe("What the customer is looking for, in plain words."),
      }),
      outputSchema: z.object({
        products: z
          .array(
            z.object({
              sku: z.string(),
              name: z.string(),
              category: z.string().nullable(),
              similarity: z
                .number()
                .nullable()
                .describe("0 to 1 for meaning matches; null when the row was found only by an exact code."),
              matchedBy: z
                .enum(["meaning", "words", "both"])
                .describe("meaning = closest description, words = exact code match, both = confirmed twice."),
            }),
          )
          .describe("Best matches first (reciprocal rank fusion of both searches)."),
        count: z.number().int(),
        message: z.string().describe("What to tell the user, including any weak-match caveat."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // Embed FIRST — a model call over the network must never hold a
      // database connection open while it waits. The words query, when
      // there is a code, runs inside the SAME tenant transaction as the
      // meaning query: the company is set before either reads a row.
      const embedded = await embedQuestion(query);
      if ("error" in embedded) return toolError(embedded.error);

      const codeToken = extractSkuToken(query);
      const { sql: meaningSql, params: meaningParams } = buildFindProductsQuery(
        who.orgId,
        toVectorLiteral(embedded.vector),
      );

      type ProductRow = {
        sku: string;
        name: string;
        category: string | null;
        similarity: number | null;
        matchedBy: "meaning" | "words" | "both";
      };

      try {
        const { meaning, words } = await forTenant(who, async (client) => {
          const meaningResult = await client.query<{
            sku: string;
            name: string;
            category_name: string | null;
            similarity: number;
          }>(meaningSql, meaningParams);
          let wordsRows: Array<{ sku: string; name: string; category_name: string | null }> = [];
          if (codeToken) {
            const keyword = buildKeywordProductsQuery(who.orgId, codeToken);
            const wordsResult = await client.query<{ sku: string; name: string; category_name: string | null }>(
              keyword.sql,
              keyword.params,
            );
            wordsRows = wordsResult.rows;
          }
          return { meaning: meaningResult.rows, words: wordsRows };
        });

        // One map, then reciprocal rank fusion decides the order: every
        // meaning row keeps its similarity, every words-only row gets
        // null (no vector stands behind it — a made-up number is a lie
        // the model might rank by).
        const bySku = new Map<string, ProductRow>();
        for (const row of meaning) {
          bySku.set(row.sku, {
            sku: row.sku,
            name: row.name,
            category: row.category_name,
            similarity: round3(Number(row.similarity)),
            matchedBy: "meaning",
          });
        }
        const wordSkus: string[] = [];
        for (const row of words) {
          wordSkus.push(row.sku);
          const existing = bySku.get(row.sku);
          if (existing) {
            existing.matchedBy = "both";
          } else {
            bySku.set(row.sku, {
              sku: row.sku,
              name: row.name,
              category: row.category_name,
              similarity: null,
              matchedBy: "words",
            });
          }
        }
        const products = rrfMerge(
          meaning.map((row) => row.sku),
          wordSkus,
        )
          .map((ranked) => bySku.get(ranked.sku)!)
          .slice(0, PRODUCT_LIMIT);

        if (products.length === 0) {
          const message = codeToken
            ? `Nothing matches "${codeToken}" by sku, name or description, and no product is close to the ` +
              `rest of the question by meaning. Check the code with the user, or use describe_schema for the full catalogue.`
            : "This company has no products with a description yet, so there is nothing to search by meaning. " +
              "Tell the user you couldn't find matches, and use describe_schema or answer_business_question for the catalogue.";
          return {
            content: [{ type: "text", text: message }],
            structuredContent: { products: [], count: 0, message },
          };
        }

        // The weak-match caveat only counts rows that HAVE a similarity
        // (a words-only match has none, and it is exact anyway).
        const scored = products.filter((row) => row.similarity !== null);
        const weakest = scored[scored.length - 1];
        const message = [
          `${products.length} product(s), best match first. Cite the sku you recommend.`,
          wordSkus.length > 0
            ? `Search by words found the code${wordSkus.length > 1 ? "s" : ""} ${wordSkus.join(", ")} — meaning alone missed codes like these.`
            : undefined,
          weakest
            ? `Similarity under 0.5 (this call's weakest scored match is ${weakest.similarity!.toFixed(3)}) is a weak match — say so.`
            : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join(" ");
        const summary =
          `${message}\n${products
            .map(
              (row, index) =>
                `${index + 1}. ${row.sku} — ${row.name} ` +
                `(${row.category ?? "no category"}, ${
                  row.similarity === null
                    ? "exact code match"
                    : `similarity ${row.similarity.toFixed(3)}${row.matchedBy === "both" ? ", code confirmed" : ""}`
                })`,
            )
            .join("\n")}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { products, count: products.length, message },
        };
      } catch (error) {
        return toolError(
          `Could not search the products (${error instanceof Error ? error.message : "unknown error"}). Try again.`,
        );
      }
    },
  );
}
