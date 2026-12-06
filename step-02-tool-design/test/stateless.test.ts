import { describe, expect, it } from "vitest";
import worker from "../src/index";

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

type RpcResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// Send one JSON-RPC tools/call straight through the Worker's fetch handler —
// the exact request a remote MCP client would POST to /mcp.
async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<{ result: RpcResult }> {
  const request = new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      // workerd does not derive a Host header when fetch() is called
      // directly, but the handler requires one (DNS-rebinding protection).
      host: "127.0.0.1",
      "content-type": "application/json",
      // Streamable HTTP clients must accept both response formats.
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  const response = await worker.fetch(
    request as IncomingFetchRequest,
    env,
    ctx,
  );
  if (response.status !== 200) {
    throw new Error(
      `unexpected status ${response.status}: ${await response.text()}`,
    );
  }

  // The stateless handler answers with a single SSE message
  // ("event: message\ndata: {...}"); parse it back to plain JSON-RPC.
  const body = await response.text();
  const dataLine = body
    .split("\n")
    .find((line) => line.startsWith("data: "));
  expect(dataLine, `unexpected response body: ${body}`).toBeDefined();
  return JSON.parse(dataLine!.slice("data: ".length)) as { result: RpcResult };
}

describe("statelessness", () => {
  it("answers 20 concurrent create_note calls each with its own text", async () => {
    const texts = Array.from(
      { length: 20 },
      (_, i) => `Concurrency-${String(i + 1).padStart(2, "0")} called Karachi Foods`,
    );

    // Fire all 20 requests at once. If any request-scoped state were shared,
    // these would interleave and bleed into each other.
    const results = await Promise.all(
      texts.map((text, i) => callTool("create_note", { text }, i + 1)),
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
      { id: "note_000000000_deadbeef" },
      99,
    );
    // isError (not a thrown exception) plus a next step the model can take.
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("list_notes");
  });
});
