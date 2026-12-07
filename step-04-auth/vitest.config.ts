import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd via Miniflare), not Node,
// so they see the same environment the deployed Worker runs in.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // Read the step's D1 migrations in Node (the test runtime cannot read
      // files) and hand them to the test Worker through a test-only binding,
      // so test/setup applies the SAME schema wrangler applies locally and
      // remotely. Not in wrangler.jsonc — the deployed Worker never needs it.
      const migrations = await readD1Migrations(
        path.join(import.meta.dirname, "migrations"),
      );
      return {
        // The step's Wrangler config supplies the compatibility date/runtime.
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations },
        },
      };
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
  },
});
