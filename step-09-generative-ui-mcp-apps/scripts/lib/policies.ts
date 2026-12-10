// scripts/lib/policies.ts — reads the sales policies ON DISK (Node has
// file access; the Worker never does). The parser itself lives in
// src/policies.ts so add_policy_document splits pasted documents the
// exact same way — one parser, two callers.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parsePolicyMarkdown, type PolicyFile } from "../../src/policies.ts";

// Re-exported so callers (scripts/embed.ts, test/db/global-setup.ts)
// import from one place whether they parse, load or both.
export { parsePolicyMarkdown, toPassageRows } from "../../src/policies.ts";
export type { PolicyFile, PolicyRule } from "../../src/policies.ts";

/**
 * Read every company's policy files: data/policies/<orgId>/*.md.
 * The subdirectory name IS the company id, so adding a company is adding
 * a folder — no list to keep in sync anywhere else.
 */
export async function loadPolicies(root: string): Promise<PolicyFile[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const orgIds = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const files: PolicyFile[] = [];
  for (const orgId of orgIds) {
    const dir = path.join(root, orgId);
    const names = (await readdir(dir))
      .filter((name) => name.endsWith(".md"))
      .sort();
    if (names.length === 0) {
      throw new Error(`${orgId}: no .md policy files in ${dir} — an empty company folder is a content bug.`);
    }
    for (const name of names) {
      const text = await readFile(path.join(dir, name), "utf8");
      const parsed = parsePolicyMarkdown(name.replace(/\.md$/, ""), text);
      files.push({ orgId, ...parsed });
    }
  }
  return files;
}
