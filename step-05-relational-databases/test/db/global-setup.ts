// Vitest GLOBAL setup: runs ONCE in the main process, before any test
// worker starts. That is the only place a destructive `--fresh` is safe —
// if each test file migrated on its own, two files would drop each other's
// schema mid-run.
//
// What it does: points the run at TEST_DATABASE_URL (a disposable Neon test
// branch), drops every non-system schema, and re-applies the committed
// numbered migrations in order. Every test therefore reads a schema this
// run created — a real Postgres, real constraints, no mocks (book lesson
// 17.3).

import { spawnSync } from "node:child_process";
import path from "node:path";
import "../dev-vars.ts"; // loads .dev.vars into process.env first

const ROOT = path.join(import.meta.dirname, "..", "..");

export default function setup(): void {
  if (!process.env.TEST_DATABASE_URL) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Point it at a disposable Neon test branch " +
        "(put it in .dev.vars next to DATABASE_URL, see .dev.vars.example). " +
        "Tests refuse to run against the dev or production database.",
    );
  }

  // npm runs scripts/migrate.ts with Node's type stripping; --fresh --test
  // drops every non-system schema on the TEST database and re-applies the
  // migrations in order.
  const result = spawnSync(
    "npm",
    ["run", "db:migrate:fresh", "--", "--test"],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: process.env,
      shell: process.platform === "win32", // npm.cmd on Windows
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `fresh migration of the test database failed (exit ${result.status}):\n` +
        `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }
}
