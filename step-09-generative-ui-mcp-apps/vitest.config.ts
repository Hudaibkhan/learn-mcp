import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
// Parses .dev.vars into process.env (real env vars win) so the test Worker
// gets the TEST connection string, never the dev one.
import "./test/dev-vars.ts";

// The tests must talk to the disposable test database: the worker binding
// DATABASE_URL is overridden here so no test can ever reach the dev branch,
// even if .dev.vars also holds a real DATABASE_URL.
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL is not set — add it to .dev.vars (see .dev.vars.example). " +
      "Tests refuse to run against the dev or production database.",
  );
}

// cloudflare.config.ts declares TWO Hyperdrive bindings (that is what production
// uses), and the Cloudflare test plugin refuses to start without a local
// connection string to emulate EACH of them. Point both emulations at the
// disposable test branches, but as learn_mcp_connector — the role the
// Worker runs as in production. Tests therefore exercise the real role
// and, from the RLS migration on, the real policies: a test that passed
// while connected as the owner would prove nothing, because the owner
// bypasses row-level security.
//
//   HYPERDRIVE           → TEST_DATABASE_URL          (shared tier)
//   HYPERDRIVE_ENTERPRISE→ TEST_ENTERPRISE_DATABASE_URL (dedicated tier)
//
// The enterprise branch gets its schema when the cross-tenant suite runs
// (test/db/global-setup.ts rebuilds BOTH test databases); until then the
// string exists but nothing dials it — every fixture is shared-tier.
const connectorPassword = process.env.CONNECTOR_PASSWORD;
if (!connectorPassword) {
  throw new Error(
    "CONNECTOR_PASSWORD is not set — add it to .dev.vars. The tests connect " +
      "as learn_mcp_connector, the same role the deployed Worker uses.",
  );
}
function connectorUrlFor(testUrl: string): string {
  const url = new URL(testUrl);
  url.username = "learn_mcp_connector";
  url.password = connectorPassword;
  return url.toString();
}
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
  connectorUrlFor(testDatabaseUrl);

const testEnterpriseUrl = process.env.TEST_ENTERPRISE_DATABASE_URL;
if (!testEnterpriseUrl) {
  throw new Error(
    "TEST_ENTERPRISE_DATABASE_URL is not set — add it to .dev.vars (the dedicated " +
      "tier's disposable test branch). The tenant router needs an emulation for the " +
      "HYPERDRIVE_ENTERPRISE binding too.",
  );
}
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
  connectorUrlFor(testEnterpriseUrl);

// Run the tests inside the Workers runtime (workerd via Miniflare), not Node,
// so they see the same environment the deployed Worker runs in.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // Read the step's D1 migrations in Node (the test runtime cannot read
      // files) and hand them to the test Worker through a test-only binding,
      // so test/setup applies the SAME schema wrangler applies locally and
      // remotely. Not in cloudflare.config.ts — the deployed Worker never needs it.
      const migrations = await readD1Migrations(
        path.join(import.meta.dirname, "migrations"),
      );
      return {
        // Use the same typed Worker config as the production build.
        config: true,
        // No remote bindings: tests never reach the network or a
        // Cloudflare login. The AI binding would be remote-only, so the
        // EMBEDDER override below keeps every test on the deterministic
        // test embedder instead (step 8, prompt 4).
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            DATABASE_URL: testDatabaseUrl,
            EMBEDDER: "test",
          },
        },
      };
    }),
  ],
  // pg (CommonJS) reaches for Node builtins by bare name — `require('net')`
  // and friends. The test optimizer resolves this config's aliases, so
  // mapping each bare builtin to its node: form does two jobs at once:
  // the optimizer treats node: specs as external instead of trying to load
  // them as files, and workerd resolves node:net / node:tls natively.
  resolve: {
    alias: {
      "zod/v4": "zod",
      ...Object.fromEntries(
        [
          "assert",
          "crypto",
          "dns",
          "events",
          "fs",
          "net",
          "path",
          "stream",
          "string_decoder",
          "tls",
          "util",
          "zlib",
        ].map((name) => [name, `node:${name}`]),
      ),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    // Once per run, before any worker: rebuild the Neon test schema from
    // the committed migrations (see test/db/global-setup.ts).
    globalSetup: ["./test/db/global-setup.ts"],
    // pg is CommonJS with relative require()s that the test runtime's
    // module resolution cannot follow (Cloudflare known issue: "Module
    // resolution"). Pre-bundling it with Vite's optimizer fixes the import
    // without changing any application code; the Node builtins it reaches
    // for stay EXTERNAL (as node: specs) instead of being bundled — the
    // optimizer cannot load them as files, and workerd provides them.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          rolldownOptions: {
            // One pattern for every Node builtin pg's tree reaches for,
            // including subpaths like util/types. The resolve.alias above
            // rewrites bare names to node: first; this accepts both forms,
            // so the optimizer leaves them for the runtime to provide.
            external: [
              /^(node:)?(assert|buffer|crypto|dns|events|fs|net|path|stream|string_decoder|tls|util|zlib)(\/.*)?$/,
            ],
          },
        },
      },
    },
  },
});
