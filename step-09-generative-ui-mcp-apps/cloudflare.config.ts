import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-09",
    compatibilityDate: "2026-12-10",
    entrypoint: "src/index.ts",
    env: {
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.secret(),
      EMBEDDER: bindings.text("workers-ai"),
      DB: bindings.d1({
        name: "learn-mcp-step-09-auth",
        id: "c09ffad4-1194-4fe9-94ea-b5961fc995f8",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        id: "ea6cbe9367fa480f9d0f27c42fd8ac3a",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "3225dc3d4f8b491ebdd3ec39f7039568",
      }),
      KV: bindings.kv({
        id: "e7ed876daf3d439ab3e86e6fbdb3c621",
      }),
      AI: bindings.ai({}),
    },
  },
});
