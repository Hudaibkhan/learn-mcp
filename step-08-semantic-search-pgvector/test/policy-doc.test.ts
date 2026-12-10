// Prompt 6's suite: add_policy_document — the admin-only write that
// feeds search_sales_policy.
//
// What it proves, in order (tests in a file run in declaration order):
//   1. a MEMBER is refused with the shared 403-style error that names
//      their role — authentication proved who, this is authorization;
//   2. a document with no numbered rules never reaches the database;
//   3. an oversized document is rejected with the limit in the message;
//   4. an admin adds a document → it is searchable immediately with its
//      line citations; the SAME document_id replaces it completely (old
//      rules stop being searchable — abstain proves it); and the new
//      document never shows up for a DIFFERENT company in the SAME
//      database (demo-stockroom shares it with xt_alpha);
//   5. the fixture is removed again, so later suites see the pristine
//      seeded policies.
//
// Runs as xt_alpha on purpose: its rows are not counted by the data
// matrix (which counts demo-stockroom and victim-org), so a document
// added here can never shift a row count another suite compares.

import { describe, expect, it } from "vitest";
import { queryAsTenant, type TenantContext } from "../src/tenant";
import { authInfoFor, callTool, type RpcResult } from "./mcp-client";

const ALPHA: TenantContext = {
  userId: "doc_alpha_user",
  orgId: "xt_alpha",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
// The SAME database, a different company: anything leaked from alpha's
// document would be visible here, because only org_id separates them.
const DEMO: TenantContext = {
  userId: "doc_demo_user",
  orgId: "demo-stockroom",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};

type AddResult = {
  document_id: string;
  title: string;
  passages: number;
  replaced: boolean;
  message: string;
};

type SearchLike = {
  passages: Array<{ document: string; line: number; content: string; similarity: number }>;
  count: number;
  abstained: boolean;
  threshold: number;
  message: string;
};

type Call<T> = { data?: T; isError?: boolean; protocolError?: { message: string }; text?: string };

let rpcId = 0;
async function call<T>(
  name: string,
  args: Record<string, unknown>,
  who: TenantContext,
): Promise<Call<T>> {
  rpcId += 1;
  const response = await callTool(name, args, rpcId, authInfoFor(who));
  const result: RpcResult | undefined = response.result;
  return {
    data: result?.structuredContent as T | undefined,
    isError: result?.isError,
    protocolError: response.error,
    text: result?.content[0]?.text,
  };
}

const addDoc = (
  who: TenantContext,
  document_id: string,
  title: string,
  content: string,
): Promise<Call<AddResult>> =>
  call<AddResult>("add_policy_document", { document_id, title, content }, who);

const search = (who: TenantContext, query: string): Promise<Call<SearchLike>> =>
  call<SearchLike>("search_sales_policy", { query }, who);

// Distinctive wording on purpose: nothing here shares concepts with the
// seeded policies or with search.test.ts's queries, so this document can
// never change another suite's rankings while it exists.
const V1 = `# Test Addendum
1. The zebra quantum flux capacitor must be calibrated every Tuesday.
2. Penguin shipments travel by unicycle only during a full moon.`;

const V2 = `# Test Addendum
1. Mango invoices are filed under the blue cabinet.
2. The nightly owl census happens at precisely dawn.
3. Copper kettles sing only in basements with carpet.`;

describe("add_policy_document", () => {
  it("refuses a member with a clear error naming their role", async () => {
    const response = await addDoc(
      { ...ALPHA, role: "member" },
      "test-addendum",
      "Test Addendum",
      V1,
    );
    expect(response.data).toBeUndefined();
    const text = response.text ?? response.protocolError?.message ?? "";
    expect(text).toMatch(/403 Forbidden/);
    expect(text).toMatch(/add_policy_document/);
    expect(text).toMatch(/"member"/);
  });

  it("rejects a document with no numbered rules, before any database work", async () => {
    const response = await addDoc(
      ALPHA,
      "test-addendum",
      "Test Addendum",
      "Just a paragraph with no numbering at all.",
    );
    expect(response.data).toBeUndefined();
    const text = response.text ?? response.protocolError?.message ?? "";
    expect(text).toMatch(/no numbered rules/);
    expect(text).toMatch(/Number each rule/);
  });

  it("rejects a document that is too large, and says the limit", async () => {
    const response = await addDoc(
      ALPHA,
      "test-addendum",
      "Test Addendum",
      `1. ok\n${"y".repeat(50_001)}`,
    );
    expect(response.data).toBeUndefined();
    const text = response.text ?? response.protocolError?.message ?? "";
    expect(text).toMatch(/too large/i);
    expect(text).toMatch(/50,000/);
  });

  it("adds a document, cites it on search, and replaces it completely", async () => {
    // ── add ─────────────────────────────────────────────────────────────
    const added = await addDoc(ALPHA, "test-addendum", "Test Addendum", V1);
    expect(added.protocolError).toBeUndefined();
    expect(added.isError).toBeFalsy();
    expect(added.data!.passages).toBe(2); // two numbered rules
    expect(added.data!.replaced).toBe(false);

    // ── searchable at once, with line citations ────────────────────────
    const found = await search(ALPHA, "zebra quantum flux capacitor");
    expect(found.isError).toBeFalsy();
    const foundResult = found.data!;
    expect(foundResult.abstained).toBe(false);
    const top = foundResult.passages[0]!;
    expect(top.document).toBe("test-addendum");
    expect(top.line).toBe(2); // heading is line 1, rule 1 is line 2
    expect(top.content).toContain("zebra quantum flux capacitor");

    // ── replace: same document_id, complete new version ────────────────
    const replaced = await addDoc(ALPHA, "test-addendum", "Test Addendum", V2);
    expect(replaced.protocolError).toBeUndefined();
    expect(replaced.isError).toBeFalsy();
    expect(replaced.data!.replaced).toBe(true);
    expect(replaced.data!.passages).toBe(3);

    // The OLD rules are gone: the old question now abstains instead of
    // citing a rule the company replaced.
    const gone = await search(ALPHA, "zebra quantum flux capacitor");
    expect(gone.isError).toBeFalsy();
    expect(gone.data!.abstained).toBe(true);
    expect(gone.data!.passages).toHaveLength(0);

    // The NEW rules are searchable at their new line numbers.
    const current = await search(ALPHA, "nightly owl census at dawn");
    expect(current.isError).toBeFalsy();
    expect(current.data!.abstained).toBe(false);
    expect(current.data!.passages[0]!.document).toBe("test-addendum");
    expect(current.data!.passages[0]!.line).toBe(3); // rule 2 of V2

    // ── cross-tenant: same database, different company ─────────────────
    // demo-stockroom's 18 passages live in the SAME database as alpha's
    // document; only org_id keeps them apart.
    const leaked = await search(DEMO, "zebra quantum flux capacitor");
    expect(leaked.isError).toBeFalsy();
    expect(leaked.data!.abstained, "another company's document leaked into a search").toBe(true);
    expect(leaked.data!.passages).toHaveLength(0);
  }, 30_000); // seven tool calls, each opening its own connection to Neon

  it("removes its fixture document again", async () => {
    // No delete tool exists (policies are replaced, not removed), so the
    // fixture goes through the same tenant-scoped path a query would:
    // passages first — they reference the document.
    await queryAsTenant(
      ALPHA.orgId,
      "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
      [ALPHA.orgId, "test-addendum"],
      ALPHA.binding,
    );
    await queryAsTenant(
      ALPHA.orgId,
      "DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2",
      [ALPHA.orgId, "test-addendum"],
      ALPHA.binding,
    );
    const remaining = await queryAsTenant<{ count: string }>(
      ALPHA.orgId,
      "SELECT count(*)::text AS count FROM policy_documents WHERE org_id = $1 AND document_id = $2",
      [ALPHA.orgId, "test-addendum"],
      ALPHA.binding,
    );
    expect(remaining.rows[0]!.count).toBe("0");
  }, 30_000);
});
