// src/policies.ts — the SHAPE of a policy document, shared by the two
// places that turn Markdown into passages:
//
//   scripts/lib/policies.ts   `npm run embed` reads .md FILES (Node has
//                             fs; this module must not — a Worker cannot
//                             read files, so the parser lives here, pure,
//                             and the loader imports it)
//   src/policy-docs.ts        add_policy_document splits a document a
//                             human just pasted — the SAME splitter, so a
//                             loaded file and a tool-added document
//                             become identical rows with identical line
//                             numbers
//
// One parser, two callers: a document added through the tool is found by
// a search that also finds the files, and every citation means the same
// thing in both.

/** One numbered rule — one passage — and where it came from. */
export interface PolicyRule {
  /** The rule's own number, as written (1, 2, 3, …). */
  rule: number;
  /** The 1-based line in the document where the rule starts — the citation. */
  line: number;
  /** The rule's text, with any wrapped lines joined by one space. */
  content: string;
}

/** A parsed document: stable id, heading, and its rules. */
export interface ParsedPolicy {
  /** Stable id: the filename without .md, or the tool's document_id. */
  documentId: string;
  /** The document's H1, or the document id when there is none. */
  title: string;
  rules: PolicyRule[];
}

/** A parsed document owned by one company. */
export interface PolicyFile extends ParsedPolicy {
  /** Company id — the subdirectory name under data/policies/ for files. */
  orgId: string;
}

/**
 * Split one Markdown document into numbered rules. A rule starts at a
 * line beginning `1.`, `2.`, … and runs until the next numbered line, a
 * heading or a blank line — so a rule that wraps over two lines stays ONE
 * passage (a rule split in half would be two citations for one answer).
 * Throws when the document holds no numbered rule: a policy that parses
 * to zero passages would load nothing, silently.
 */
export function parsePolicyMarkdown(documentId: string, text: string): ParsedPolicy {
  const lines = text.split(/\r?\n/);
  const rules: PolicyRule[] = [];
  let title = documentId;

  for (const [index, rawLine] of lines.entries()) {
    const heading = rawLine.match(/^#\s+(.+)$/);
    if (heading && rules.length === 0 && title === documentId) {
      title = heading[1]!.trim();
      continue;
    }
    const numbered = rawLine.match(/^(\d+)\.\s+(.*)$/);
    if (numbered) {
      rules.push({ rule: Number(numbered[1]), line: index + 1, content: numbered[2]!.trim() });
      continue;
    }
    const isBlank = rawLine.trim() === "";
    const isHeading = /^#/.test(rawLine);
    if (!isBlank && !isHeading && rules.length > 0) {
      // A wrapped continuation of the previous rule — join it, do not
      // start a new passage.
      const current = rules[rules.length - 1]!;
      current.content = `${current.content} ${rawLine.trim()}`;
    }
  }

  if (rules.length === 0) {
    throw new Error(
      `"${documentId}" contains no numbered rules (lines starting "1.", "2.", …) — ` +
        `a document that parses to zero passages would load nothing. Number each rule on its own line.`,
    );
  }
  return { documentId, title, rules };
}

/**
 * The exact rows to insert for one document, embeddings attached — used
 * by both callers, so a count mismatch (a partial embed) is caught in
 * one place instead of leaving passages without vectors.
 */
export function toPassageRows(
  file: ParsedPolicy,
  embeddings: readonly number[][],
): Array<{ documentId: string; line: number; content: string; embedding: number[] }> {
  if (embeddings.length !== file.rules.length) {
    throw new Error(
      `${file.documentId}: ${file.rules.length} rule(s) but ${embeddings.length} embedding(s) — ` +
        `a partial embed would leave passages without vectors.`,
    );
  }
  return file.rules.map((rule, index) => ({
    documentId: file.documentId,
    line: rule.line,
    content: rule.content,
    embedding: embeddings[index]!,
  }));
}
