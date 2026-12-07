import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { RequestIdentity } from "../src/identity";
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

const testIdentity: RequestIdentity = {
  userId: "user_test",
  orgId: "org_test",
  role: "owner",
};

describe("statelessness", () => {
  it("answers 20 concurrent create_note calls each with its own text", async () => {
    const texts = Array.from(
      { length: 20 },
      (_, i) => `Concurrency-${String(i + 1).padStart(2, "0")} called Karachi Foods`,
    );
    const authInfo = authInfoFor(testIdentity);

    // Fire all 20 requests at once. If any request-scoped state were shared,
    // these would interleave and bleed into each other.
    const results = await Promise.all(
      texts.map((text, i) => callTool("create_note", { text }, i + 1, authInfo)),
    );

    const ids = new Set<string>();
    for (const [i, text] of texts.entries()) {
      const result = results[i].result;
      expect(result.isError, `create_note(${text}) failed`).toBeUndefined();
      // Each response must carry exactly the text from ITS OWN request.
      const stored = result.structuredContent as { id: string; text: string };
      expect(stored.text).toBe(text);
      expect(result.content[0]?.text).toContain(text.split(" ")[0]);
      ids.add(stored.id);
    }
    // 20 calls, 20 distinct notes — no overwrites either.
    expect(ids.size).toBe(20);
  });

  it("returns a recoverable error for an unknown note id", async () => {
    const { result } = await callTool(
      "get_note",
      { id: "000000000_deadbeef" },
      99,
      authInfoFor(testIdentity),
    );
    // isError (not a thrown exception) plus a next step the model can take.
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("list_notes");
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
      "create_note",
      { text: "should never be stored" },
      1,
      null,
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("verified user");
  });

  it("runs normally when an identity is attached", async () => {
    const { result } = await callTool(
      "create_note",
      { text: "identity attached note" },
      2,
      authInfoFor(testIdentity),
    );
    expect(result.isError).toBeUndefined();
    const stored = result.structuredContent as { text: string };
    expect(stored.text).toBe("identity attached note");
  });
});
