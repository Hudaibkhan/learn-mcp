import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { TenantContext } from "../src/identity";
import { authInfoFor, callTool } from "./mcp-client";

// The Worker reads its bindings from "cloudflare:workers" (the official
// pattern), so this stub is only here to satisfy the fetch() signature.
const env = {} as Env;
const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

// The handler's fetch expects an *incoming* Request (Cf = IncomingRequestCfProperties),
// while a Request we construct is typed with the broader CfProperties union
// (IncomingRequestCfProperties | RequestInitCfProperties). Same object at
// runtime — this cast just narrows the type to what the handler declares.
type IncomingFetchRequest = Parameters<typeof worker.fetch>[0];

// The demo company the migrations seeded: these tests need a company that
// actually has a year of sales rows.
const seeded: TenantContext = {
  userId: "user_test",
  orgId: "demo-stockroom",
  role: "owner",
  tier: "shared",
  binding: "HYPERDRIVE",
};

describe("statelessness", () => {
  it("answers 20 concurrent business-question calls each with its own answer", async () => {
    // Alternate two questions so a shared, request-scoped mix-up would show:
    // every response must echo ITS OWN question, not the neighbour's.
    const questions = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? ("monthly_revenue" as const) : ("top_products" as const),
    );
    const authInfo = authInfoFor(seeded);

    // Fire all 20 requests at once. If any request-scoped state were shared,
    // these would interleave and bleed into each other.
    const responses = await Promise.all(
      questions.map((question, i) =>
        callTool("answer_business_question", { question }, i + 1, authInfo),
      ),
    );

    for (const [i, question] of questions.entries()) {
      const result = responses[i].result;
      expect(result, `call ${i} returned no result`).toBeDefined();
      expect(result!.isError, `question ${question} failed`).toBeUndefined();
      // Each response carries exactly the question from ITS OWN request.
      const structured = result!.structuredContent as { question: string };
      expect(structured.question).toBe(question);
    }
  });

  it("rejects a question that is not in the enum, instead of guessing SQL", async () => {
    const { result, error } = await callTool(
      "answer_business_question",
      { question: "DROP TABLE customers; --" },
      99,
      authInfoFor(seeded),
    );
    // Either shape is a refusal: a protocol error or an isError result. The
    // point is that no SQL ran and the model is told what IS available.
    const message =
      error?.message ?? result?.content[0]?.text ?? JSON.stringify(result);
    expect(result?.isError === true || error !== undefined).toBe(true);
    expect(message).toMatch(/enum|question|invalid/i);
  });
});

describe("the endpoint requires a token", () => {
  it("answers 401 with the RFC 9728 discovery challenge when no token is sent", async () => {
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    const response = await worker.fetch(
      request as IncomingFetchRequest,
      env,
      ctx,
    );
    expect(response.status).toBe(401);

    // The challenge is how a client learns where to get a token: it must
    // name our protected-resource metadata document.
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge.toLowerCase()).toContain("bearer");
    expect(challenge).toContain("resource_metadata");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("answers 401 for a garbage token too, not 200", async () => {
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer not-a-real-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    const response = await worker.fetch(
      request as IncomingFetchRequest,
      env,
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it("still answers the CORS preflight, which carries no token by design", async () => {
    const request = new Request("http://127.0.0.1/mcp", {
      method: "OPTIONS",
      headers: {
        host: "127.0.0.1",
        origin: "http://127.0.0.1",
        "access-control-request-method": "POST",
      },
    });

    const response = await worker.fetch(
      request as IncomingFetchRequest,
      env,
      ctx,
    );
    expect(response.status).not.toBe(401);
    expect(
      response.headers.get("access-control-allow-origin"),
    ).not.toBeNull();
  });
});

describe("tools run as a verified caller", () => {
  it("refuses to run a tool when the request carries no identity", async () => {
    // The guard always supplies an identity; this asserts the tool-side half
    // of the rule — a request that somehow arrives without one is refused
    // rather than running as nobody.
    const { result } = await callTool(
      "describe_schema",
      {},
      1,
      null,
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("verified user");
  });

  it("runs normally when an identity is attached", async () => {
    const { result } = await callTool(
      "describe_schema",
      {},
      2,
      authInfoFor(seeded),
    );
    expect(result?.isError).toBeUndefined();
    const structured = result?.structuredContent as { tables: unknown[] };
    expect(structured.tables.length).toBeGreaterThan(0);
  });
});
