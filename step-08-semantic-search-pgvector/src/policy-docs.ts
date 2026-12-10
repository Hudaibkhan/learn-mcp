// add_policy_document (step 8, prompt 6): the WRITE half of the policy
// example — an admin pastes a document, the server splits it into one
// passage per numbered rule, embeds the passages through the AI binding
// and REPLACES the previous version of that document for the company,
// all in one transaction.
//
// WHY REPLACE, NOT APPEND: a policy document has one current version.
// Appending would leave stale rules from an old draft searchable next to
// the new ones — and a search that can return a rule the company deleted
// is exactly the confident wrong answer this step exists to prevent. One
// document id, one transaction, delete-then-insert: the previous version
// is gone before the new one exists, and a failure midway rolls the
// whole unit of work back (never a document with half its rules).
//
// WHO MAY: admins and owners only (requireAdmin — the role read fresh on
// this request, so a demotion takes effect immediately), and the same
// tenant transaction every write uses: the company comes from the
// verified token, never from the tool's arguments.

import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { embed, toVectorLiteral } from "./embed";
import type { TenantContext } from "./identity";
import { parsePolicyMarkdown, toPassageRows } from "./policies";
import { forTenant } from "./tenant";
import { requireAdmin, requireCaller, toolError } from "./toolkit";

// A pasted document is not a database dump: 50,000 characters is far
// more than any policy (the three files behind npm run embed are under
// 2,000 each) and keeps one call's embedding batch sensible. The limit
// is stated in the schema's message so the model can split the document
// instead of retrying blindly.
const MAX_CONTENT_CHARS = 50_000;
// One embedding batch per document, so a cap on rules is also a cap on
// the work one call can ask of Workers AI.
const MAX_RULES = 100;

export function registerPolicyDocTools(
  server: McpServer,
  identity: TenantContext | undefined,
): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add policy document",
      description:
        "Add or REPLACE a policy document for THIS company (admins and owners only). The content must be Markdown with each rule numbered on its own line (\"1. …\", \"2. …\"); wrapped lines are joined automatically. Each numbered rule becomes one searchable passage with a line citation, embedded by the same model search_sales_policy uses. Providing an existing document_id REPLACES that document's previous version completely — old rules stop being searchable. Use when the user pastes or updates a policy (discounts, returns, credit terms); do not use for questions (use search_sales_policy).",
      inputSchema: z.object({
        document_id: z
          .string()
          .min(1)
          .max(64)
          .regex(
            /^[a-z0-9][a-z0-9-]*$/,
            "Lowercase letters, digits and hyphens only, e.g. \"discounts\" or \"returns-2026\".",
          )
          .describe("Stable id for this document; reuse it to replace the previous version."),
        title: z
          .string()
          .min(1)
          .max(200)
          .describe("Human heading shown with citations, e.g. \"Discount policy\"."),
        content: z
          .string()
          .min(1)
          .max(
            MAX_CONTENT_CHARS,
            `The document is too large (limit ${MAX_CONTENT_CHARS.toLocaleString("en-US")} characters). ` +
              `Split it into smaller documents and add each one with its own document_id.`,
          )
          .describe("The Markdown document: one numbered rule per line."),
      }),
      outputSchema: z.object({
        document_id: z.string(),
        title: z.string(),
        passages: z.number().int().describe("Numbered rules stored (one passage each)."),
        replaced: z.boolean().describe("True if a previous version of this document existed."),
        message: z.string().describe("What to tell the user."),
      }),
      annotations: {
        // It writes, and it overwrites the previous version — but the
        // same input always lands in the same state, so it is idempotent
        // (the same annotations settings.ts's write tools carry).
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document_id, title, content }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // AUTHORIZATION before any work: the token proved who; this decides
      // whether who may. Members get the shared 403-style refusal that
      // names their role and what to do instead (toolkit.ts).
      const denied = requireAdmin(who, "add_policy_document");
      if (denied) return denied;

      // ── split and embed BEFORE the transaction opens ────────────────
      // Parsing is pure; embedding is a network call. Neither may hold a
      // database connection open while it runs. A document with no
      // numbered rules never reaches the database (parse throws, with
      // the fix in its message).
      let rows: ReturnType<typeof toPassageRows>;
      try {
        const parsed = parsePolicyMarkdown(document_id, content);
        if (parsed.rules.length > MAX_RULES) {
          return toolError(
            `The document has ${parsed.rules.length} numbered rules; the limit is ${MAX_RULES} per document. ` +
              `Split it into smaller documents and add each with its own document_id.`,
          );
        }
        const vectors = await embed(
          env,
          parsed.rules.map((rule) => rule.content),
        );
        rows = toPassageRows(parsed, vectors);
      } catch (error) {
        return toolError(
          `The document could not be turned into passages (${error instanceof Error ? error.message : "unknown error"}).`,
        );
      }

      // ── replace, one transaction ─────────────────────────────────────
      // forTenant opens the transaction and sets the company first; the
      // delete-then-insert runs entirely inside it, so the previous
      // version is replaced completely or not at all — a failure on
      // passage 7 cannot leave a document with six old rules and one
      // new one behind.
      try {
        return await forTenant(who, async (client) => {
          const existing = await client.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM policy_passages WHERE org_id = $1 AND document_id = $2",
            [who.orgId, document_id],
          );
          const previousCount = Number(existing.rows[0]!.count);

          await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [
            who.orgId,
            document_id,
          ]);
          await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [
            who.orgId,
            document_id,
          ]);
          await client.query(
            "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)",
            [who.orgId, document_id, title],
          );
          for (const row of rows) {
            await client.query(
              `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
               VALUES ($1, $2, $3, $4, $5::vector)`,
              [who.orgId, row.documentId, row.line, row.content, toVectorLiteral(row.embedding)],
            );
          }

          const replaced = previousCount > 0;
          const message = replaced
            ? `Replaced "${title}" (${document_id}): its previous ${previousCount} passage(s) are gone and ` +
              `${rows.length} new one(s) are searchable. search_sales_policy cites document "${document_id}" with the line numbers of THIS version.`
            : `Added "${title}" (${document_id}) with ${rows.length} passage(s). ` +
              `search_sales_policy can find them now, citing document "${document_id}" and the line number.`;
          return {
            content: [{ type: "text", text: message }],
            structuredContent: {
              document_id,
              title,
              passages: rows.length,
              replaced,
              message,
            },
          };
        });
      } catch (error) {
        return toolError(
          `Could not save the document (${error instanceof Error ? error.message : "unknown error"}). ` +
            `Nothing was saved — the previous version (if any) is still in place. Try again.`,
        );
      }
    },
  );
}
