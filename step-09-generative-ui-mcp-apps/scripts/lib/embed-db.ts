// scripts/lib/embed-db.ts — the SQL half of loading embeddings, shared
// by `npm run embed` (production) and test/db/global-setup.ts (fixtures).
// ONE implementation: the rows a test proves isolation with are written
// by the same code that loads a real company's policies, so a test can
// never pass because the fixture path differs from the production path.

import type { Client } from "pg";
import { toVectorLiteral } from "../../src/embed.ts";
import type { EmbedFn } from "./embed-node.ts";
import type { PolicyFile } from "./policies.ts";
import { toPassageRows } from "./policies.ts";

export { toVectorLiteral };

/**
 * Replace ONE company's policy documents and passages in a single
 * transaction: passages first (they reference the documents by foreign
 * key), then documents, then insert both. Re-running never duplicates,
 * and a file deleted from disk leaves no orphan rows behind.
 *
 * The company is set as the tenant as the first statement — the rule
 * every writer follows, even one whose role bypasses the policy today
 * (scripts/migrate.ts explains why). Embedding happens BEFORE the
 * transaction opens: a model call over the network must never hold a
 * transaction (and its connection) open while it waits.
 *
 * Returns one count per document, for the caller's log line.
 */
export async function replaceOrgPolicies(
  client: Client,
  orgId: string,
  files: PolicyFile[],
  embed: EmbedFn,
): Promise<Array<{ documentId: string; passages: number }>> {
  const embedded = await Promise.all(
    files.map(async (file) => ({
      file,
      rows: toPassageRows(file, await embed(file.rules.map((rule) => rule.content))),
    })),
  );

  const written: Array<{ documentId: string; passages: number }> = [];
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
    for (const { file, rows } of embedded) {
      await client.query(
        "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)",
        [orgId, file.documentId, file.title],
      );
      for (const row of rows) {
        await client.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, row.documentId, row.line, row.content, toVectorLiteral(row.embedding)],
        );
      }
      written.push({ documentId: file.documentId, passages: rows.length });
    }
    await client.query("COMMIT");
    return written;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Re-embed EVERY product description in the database — not only the NULL
 * ones. One run therefore leaves the whole database on ONE embedder: a
 * later run with a different EMBEDDER replaces instead of mixing two
 * coordinate systems in one table (book lesson 19.14). Returns the number
 * of products updated.
 */
export async function embedProductDescriptions(client: Client, embed: EmbedFn): Promise<number> {
  const products = await client.query<{ org_id: string; sku: string; description: string }>(
    "SELECT org_id, sku, description FROM products WHERE description IS NOT NULL ORDER BY org_id, sku",
  );
  if (products.rows.length === 0) return 0;

  const vectors = await embed(products.rows.map((row) => row.description));
  if (vectors.length !== products.rows.length) {
    throw new Error(
      `product descriptions: ${products.rows.length} text(s) but ${vectors.length} vector(s) — ` +
        `refusing a partial embed.`,
    );
  }

  const byOrg = new Map<string, Array<{ sku: string; embedding: string }>>();
  products.rows.forEach((row, index) => {
    const list = byOrg.get(row.org_id) ?? [];
    list.push({ sku: row.sku, embedding: toVectorLiteral(vectors[index]!) });
    byOrg.set(row.org_id, list);
  });

  for (const [orgId, list] of byOrg) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      for (const item of list) {
        await client.query(
          "UPDATE products SET description_embedding = $1::vector WHERE org_id = $2 AND sku = $3",
          [item.embedding, orgId, item.sku],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }
  return products.rows.length;
}
