import type { RequestIdentity } from "../src/identity";
import { mcpHandler } from "../src/mcp";

export type RpcResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// What a verified access token turns into (index.ts's auth guard). Tests
// inject it directly through the handler's AuthInfo pass-through — the same
// channel production uses — so no test needs to mint a signed JWT: token
// verification itself belongs to requireMcpAuth, which the 401 tests in
// stateless.test.ts exercise through the Worker's real fetch.
export function authInfoFor(identity: RequestIdentity) {
  return {
    token: "test-access-token",
    clientId: "test-client",
    scopes: ["openid", "profile"],
    extra: { identity },
  };
}

// Send one JSON-RPC tools/call through the MCP handler — the exact body a
// remote MCP client POSTs to /mcp after authenticating. Pass `null` as
// authInfo to simulate a request that somehow arrived with no identity.
//
// Returns the FULL JSON-RPC message: `result` for a tool answer, `error`
// for a protocol-level rejection (a bad enum value, an unknown tool). Tests
// assert on whichever one came back instead of guessing.
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  authInfo: ReturnType<typeof authInfoFor> | null,
): Promise<{
  result?: RpcResult;
  error?: { code: number; message: string };
}> {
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

  const response = await mcpHandler.fetch(
    request as unknown as Parameters<typeof mcpHandler.fetch>[0],
    authInfo === null ? undefined : { authInfo },
  );
  if (response.status !== 200) {
    throw new Error(
      `unexpected status ${response.status}: ${await response.text()}`,
    );
  }

  // The stateless handler answers with a single SSE message
  // ("event: message\ndata: {...}"); parse it back to plain JSON-RPC.
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (dataLine === undefined) {
    throw new Error(`unexpected response body: ${body}`);
  }
  return JSON.parse(dataLine.slice("data: ".length)) as {
    result?: RpcResult;
    error?: { code: number; message: string };
  };
}
