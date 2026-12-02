import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd via Miniflare), not Node,
// so they see the same environment the deployed Worker runs in.
export default defineConfig({
  plugins: [
    cloudflareTest({
      // The step's Wrangler config supplies the compatibility date/runtime.
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
