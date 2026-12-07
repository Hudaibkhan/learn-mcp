import { createMcpHandler } from "agents/mcp/server";
import { identityFromAuthInfo } from "./identity";
import { createMcpServer } from "./server";

// The MCP endpoint's handler: ONE long-lived instance (its `notify` is what
// reaches every open subscriptions/listen stream), while the SERVER it builds
// is fresh for every request.
//
// The factory receives McpRequestContext — including the AuthInfo that the
// auth guard in index.ts verified and attached — so each request's server
// knows who is calling before a single tool runs. The same factory backs
// every protocol era the handler serves, so identity never depends on which
// era the client speaks.
export const mcpHandler = createMcpHandler((ctx) =>
  createMcpServer(mcpHandler.notify, identityFromAuthInfo(ctx.authInfo)),
);
