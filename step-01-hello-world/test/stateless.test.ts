import { describe, expect, it } from "vitest";
import worker from "../src/index";

// The test pool gives us the right global types (Request, ExecutionContext)
// from the same worker-configuration.d.ts the Worker itself uses.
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

// Send one JSON-RPC tools/call straight through the Worker's fetch handler —
// the exact request a remote MCP client would POST to /mcp.
async function callGreet(name: string, id: number) {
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
      params: { name: "greet", arguments: { name } },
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
  return JSON.parse(dataLine!.slice("data: ".length)) as {
    result: {
      content: Array<{ type: string; text: string }>;
      structuredContent: { greeting: string };
      isError?: boolean;
    };
  };
}

describe("statelessness", () => {
  it("answers 20 concurrent greet calls each with its own name", async () => {
    const names = Array.from(
      { length: 20 },
      (_, i) => `Concurrency-${String(i + 1).padStart(2, "0")}`,
    );

    // Fire all 20 requests at once. If any request-scoped state were shared,
    // these would interleave and bleed into each other.
    const results = await Promise.all(
      names.map((name, i) => callGreet(name, i + 1)),
    );

    for (const [i, name] of names.entries()) {
      const result = results[i].result;
      expect(result.isError, `greet(${name}) failed`).toBeUndefined();
      // Each response must echo exactly the name from ITS OWN request.
      expect(result.structuredContent.greeting).toBe(
        `Hello, ${name}! Welcome to Stockroom.`,
      );
      expect(result.content[0]?.text).toBe(
        `Hello, ${name}! Welcome to Stockroom.`,
      );
    }
  });
});
