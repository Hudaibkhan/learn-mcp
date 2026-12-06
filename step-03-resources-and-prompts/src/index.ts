import { createMcpHandler } from "agents/mcp/server";
import { createMcpServer } from "./server";

// The handler is created ONCE, when the Worker isolate starts (module scope).
// It must be a single instance so notification routing can reach open streams.
// It holds no request state: for every request it calls createMcpServer(),
// which builds a fresh McpServer for that request alone.
//
// Step 3: create_note/delete_note must tell clients the resource list changed.
// That signal lives on the HANDLER (handler.notify.resourcesChanged()), while
// the tools live in server.ts — so the factory hands notify to each server it
// builds. The factory only runs per request, by which time `handler` exists.
const handler = createMcpHandler(() => createMcpServer(handler.notify));

// Export an object with fetch() — never export the handler callable itself,
// because Wrangler would treat a function default export as a WorkerEntrypoint.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
