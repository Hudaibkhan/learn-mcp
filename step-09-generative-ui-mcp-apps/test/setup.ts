import { applyD1Migrations, env } from "cloudflare:test";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { beforeAll } from "vitest";

// The test D1 database starts EMPTY — wrangler's `migrations apply` only ever
// touched wrangler's own local state, not this test runtime's. So before any
// test runs, apply the step's migrations (passed in by vitest.config.ts via
// the TEST_MIGRATIONS binding) to the same schema production runs against.
//
// TEST_MIGRATIONS is a test-only binding, so the generated Env types (from
// cloudflare.config.ts) do not know it — this is the one place that casts.
const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] })
  .TEST_MIGRATIONS;

beforeAll(async () => {
  await applyD1Migrations(env.DB, migrations);
});
