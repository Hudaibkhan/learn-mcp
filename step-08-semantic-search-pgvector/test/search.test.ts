// Prompt 5's suite: search_sales_policy and find_products — the three
// things this step promises, each checked against the REAL seeded data
// (global-setup rebuilds both databases and embeds the policies with the
// test embedder before any test runs):
//
//   1. CITE     a policy question returns the right rule with document,
//                line and a similarity at or above the threshold.
//   2. ABSTAIN  an off-topic question returns NO passages and
//                abstained: true — never the nearest wrong rule.
//   3. ISOLATE  one company's search never returns another company's
//                passage — the step's required test. xt_alpha and
//                xt_beta carry NEARLY IDENTICAL fixture wordings ("early
//                payment discount" for both, at different numbers), and
//                both rows physically exist in BOTH databases, so only
//                the query's own org_id filter can be separating them.
//                Demo's 18 passages sit in the same database too: a leak
//                of ANY other company would show in the same assertion.
//
// All of it runs with EMBEDDER=test (the vitest config forces it): no
// network, no Cloudflare login, identical numbers on every machine.

import { describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant";
import { authInfoFor, callTool, type RpcResult } from "./mcp-client";

// Contexts exactly as index.ts's guard builds them after verifying a
// token — shared pair for the shared companies, enterprise pair for the
// dedicated one (step 7's router picks the database from `binding`).
const DEMO: TenantContext = {
  userId: "search_demo_user",
  orgId: "demo-stockroom",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const VICTIM: TenantContext = {
  userId: "search_victim_user",
  orgId: "victim-org",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const ALPHA: TenantContext = {
  userId: "xt_alpha_user",
  orgId: "xt_alpha",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};
const BETA: TenantContext = {
  userId: "xt_beta_user",
  orgId: "xt_beta",
  role: "owner",
  tier: "enterprise",
  binding: "HYPERDRIVE_ENTERPRISE",
};

type PolicyResult = {
  passages: Array<{ document: string; title: string; line: number; content: string; similarity: number }>;
  count: number;
  abstained: boolean;
  threshold: number;
  message: string;
};

type ProductResult = {
  products: Array<{
    sku: string;
    name: string;
    category: string | null;
    similarity: number | null;
    matchedBy: "meaning" | "words" | "both";
  }>;
  count: number;
  message: string;
};

// The tool's structuredContent, plus the two ways a call can fail: a
// JSON-RPC `error` (protocol-level) or isError on the result (the tool's
// own recoverable error message).
type Call<T> = { data?: T; isError?: boolean; protocolError?: { message: string }; text?: string };

async function call<T>(name: string, args: Record<string, unknown>, who: TenantContext): Promise<Call<T>> {
  const response = await callTool(name, args, nextId(), authInfoFor(who));
  const result: RpcResult | undefined = response.result;
  return {
    data: result?.structuredContent as T | undefined,
    isError: result?.isError,
    protocolError: response.error,
    text: result?.content[0]?.text,
  };
}

let rpcId = 0;
const nextId = (): number => (rpcId += 1);

const searchPolicy = (who: TenantContext, query: string): Promise<Call<PolicyResult>> =>
  call<PolicyResult>("search_sales_policy", { query }, who);

const findProducts = (who: TenantContext, query: string): Promise<Call<ProductResult>> =>
  call<ProductResult>("find_products", { query }, who);

describe("search_sales_policy", () => {
  it("cites the right rule: document, line and similarity above the threshold", async () => {
    const response = await searchPolicy(
      DEMO,
      "what discount can a new customer get on their first order",
    );
    expect(response.protocolError).toBeUndefined();
    expect(response.isError).toBeFalsy();

    const result = response.data!;
    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThan(0);

    // The nearest passage IS the first rule of the discount policy —
    // file line 3 (line 1 is the heading, line 2 the blank).
    const top = result.passages[0]!;
    expect(top.document).toBe("discounts");
    expect(top.line).toBe(3);
    expect(top.content).toContain("15%");
    expect(top.similarity).toBeGreaterThanOrEqual(result.threshold);
    expect(top.similarity).toBeLessThanOrEqual(1);

    // Every returned passage clears the threshold — the whole point of
    // filtering: nothing below it may be cited.
    for (const passage of result.passages) {
      expect(passage.similarity).toBeGreaterThanOrEqual(result.threshold);
      expect(passage.content.length).toBeGreaterThan(0);
      expect(passage.title.length).toBeGreaterThan(0);
    }
  });

  it("abstains on an off-topic question instead of citing the nearest wrong rule", async () => {
    const response = await searchPolicy(
      DEMO,
      "what is the airspeed velocity of an unladen swallow",
    );
    expect(response.protocolError).toBeUndefined();
    expect(response.isError).toBeFalsy();

    const result = response.data!;
    expect(result.abstained).toBe(true);
    expect(result.passages).toHaveLength(0);
    expect(result.count).toBe(0);
    // The message must tell the model what to say — not just that
    // nothing was found.
    expect(result.message).toMatch(/policies don't cover/i);
    expect(result.message).toMatch(/do NOT answer from memory/i);
  });

  it("never returns another company's passage (the step's required test)", async () => {
    // Near-identical fixture wordings: BOTH companies' rows exist in the
    // SAME database, so only org_id can separate them. A leak of beta —
    // or of the demo company, whose 18 passages also live there — shows
    // up in these assertions.
    const query = "early payment discount";

    const alpha = await searchPolicy(ALPHA, query);
    expect(alpha.protocolError).toBeUndefined();
    expect(alpha.isError).toBeFalsy();
    const alphaResult = alpha.data!;
    expect(alphaResult.abstained).toBe(false);
    expect(alphaResult.passages.length).toBeGreaterThan(0);
    expect(alphaResult.passages[0]!.content).toContain("Alpha Retail");
    for (const passage of alphaResult.passages) {
      expect(passage.content).not.toContain("Beta Wholesale");
      expect(passage.content).not.toContain("New customers get a discount");
      expect(passage.content).not.toContain("Victim refund");
    }

    // The dedicated company searches its OWN database through the same
    // tool and must see only its own row.
    const beta = await searchPolicy(BETA, query);
    expect(beta.protocolError).toBeUndefined();
    expect(beta.isError).toBeFalsy();
    const betaResult = beta.data!;
    expect(betaResult.abstained).toBe(false);
    expect(betaResult.passages[0]!.content).toContain("Beta Wholesale");
    for (const passage of betaResult.passages) {
      expect(passage.content).not.toContain("Alpha Retail");
      expect(passage.content).not.toContain("New customers get a discount");
    }

    // And a third shared company with one passage of its own: only that
    // passage, never the demo company's 18.
    const victim = await searchPolicy(VICTIM, "how many days is the refund window after delivery");
    expect(victim.protocolError).toBeUndefined();
    expect(victim.isError).toBeFalsy();
    const victimResult = victim.data!;
    expect(victimResult.abstained).toBe(false);
    expect(victimResult.passages[0]!.content).toContain("Victim refund window");
    for (const passage of victimResult.passages) {
      expect(passage.content).not.toContain("New customers get a discount");
      expect(passage.content).not.toContain("Alpha Retail");
      expect(passage.content).not.toContain("Beta Wholesale");
    }
  });

  it("refuses to search when the caller has no company", async () => {
    const response = await searchPolicy({ ...DEMO, orgId: "" }, "anything");
    expect(response.protocolError ?? response.isError).toBeTruthy();
    expect(response.data).toBeUndefined();
  });
});

describe("find_products", () => {
  it("finds a product by meaning, not by shared words", async () => {
    // The question shares NO words with the product's name ("Nimbus
    // Cola 1.5L") — only its description's meaning ("chilled ... soft
    // drink") matches. That is the reason this tool exists.
    const response = await findProducts(DEMO, "something for keeping vaccines cold");
    expect(response.protocolError).toBeUndefined();
    expect(response.isError).toBeFalsy();

    const result = response.data!;
    expect(result.count).toBeGreaterThan(0);
    expect(result.products[0]!.sku).toBe("B-200"); // the chilled cola
    expect(result.products[0]!.similarity).toBeGreaterThan(0);
    // Similarity is reported for every row so the model can judge a
    // weak match instead of trusting the ranking blindly.
    for (const product of result.products) {
      expect(product.sku.length).toBeGreaterThan(0);
      expect(product.similarity).toBeGreaterThanOrEqual(0);
      expect(product.similarity).toBeLessThanOrEqual(1);
      // This query carries no code, so words never ran: every row must
      // be a meaning match with a real similarity.
      expect(product.matchedBy).toBe("meaning");
    }
  });

  it("finds an exact code meaning alone misses (the hybrid the eval proved)", async () => {
    // The retrieval eval measured meaning at 2/3 on the product-code
    // questions while words scored 3/3 — E-500 was the miss. The shipped
    // find_products merges both (RRF in search-core.ts), so the code the
    // user typed must come back, word-confirmed, at the top.
    const response = await findProducts(DEMO, "Do we stock E-500?");
    expect(response.protocolError).toBeUndefined();
    expect(response.isError).toBeFalsy();

    const result = response.data!;
    expect(result.count).toBeGreaterThan(0);
    const top = result.products[0]!;
    expect(top.sku).toBe("E-500");
    expect(top.matchedBy).not.toBe("meaning"); // words (or both) ranked it here
    // A words-only row has NO similarity — there is no vector behind it,
    // and a made-up number is a lie the model might rank by.
    for (const product of result.products) {
      if (product.matchedBy === "words") expect(product.similarity).toBeNull();
      else expect(product.similarity).not.toBeNull();
    }
  });

  it("a code question never reaches another company's catalogue", async () => {
    // xt_alpha shares the database with demo-stockroom (whose E-500
    // exists): only org_id can keep the code match on demo's side.
    const alpha = await findProducts(ALPHA, "Do we stock E-500?");
    expect(alpha.protocolError).toBeUndefined();
    expect(alpha.isError).toBeFalsy();
    expect(alpha.data!.count).toBe(0);
    for (const product of alpha.data!.products) {
      expect(product.sku).not.toBe("E-500");
    }
    // The message explains the empty result instead of guessing.
    expect(alpha.data!.message).toMatch(/E-500/);
  });

  it("returns only described products, and says so honestly when there are none", async () => {
    // victim-org's product has no description (and therefore no
    // embedding) — it must not surface for anyone, and the tool must
    // explain the empty result instead of returning a wrong guess.
    const victim = await findProducts(VICTIM, "anything at all the customer might want");
    expect(victim.protocolError).toBeUndefined();
    expect(victim.isError).toBeFalsy();
    expect(victim.data!.count).toBe(0);
    expect(victim.data!.products).toHaveLength(0);
    expect(victim.data!.message).toMatch(/no products with a description/i);

    // The demo company's described products never leak into victim-org's
    // answers (they are the only described products in this database).
    const demo = await findProducts(DEMO, "something for keeping vaccines cold");
    expect(demo.data!.count).toBeGreaterThan(0);
    for (const product of demo.data!.products) {
      expect(product.sku).not.toBe("SKU-ALPHA");
      expect(product.sku).not.toBe("SKU-BETA");
    }
  });
});
