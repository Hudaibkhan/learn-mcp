import { createMcpHandler } from "agents/mcp/server";
import { createMcpServer } from "./server";

// The handler is created ONCE, when the Worker isolate starts (module scope).
// It must be a single instance so notification routing can reach open streams.
// It holds no request state: for every request it calls createMcpServer(),
// which builds a fresh McpServer for that request alone.
const handler = createMcpHandler(createMcpServer);

// Export an object with fetch() — never export the handler callable itself,
// because Wrangler would treat a function default export as a WorkerEntrypoint.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
