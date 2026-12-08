// The migration runner: applies the numbered SQL files in db/migrations/ to
// one Neon database, IN ORDER, recording each one that ran.
//
//   npm run db:migrate          apply what is missing (DATABASE_URL)
//   npm run db:migrate -- --dev apply to the local dev branch (DEV_DATABASE_URL)
//   npm run db:status           show applied / pending
//   npm run db:migrate:fresh    DROP everything, then apply all (test DBs only)
//
// Why a runner in the project (book lesson 19.6): a migration file is
// write-once. Editing an old file makes every database that already ran it
// drift from the ones that haven't. So each change is a NEW numbered file,
// applied once, in order, and remembered in the schema_migrations table —
// every database ends up with the same schema.
//
// ROW-LEVEL SECURITY AND THIS RUNNER (migration 0006): each file runs in
// its OWN transaction, and 0001-0004 load all the demo data BEFORE 0006
// enables any policy — so the seed INSERTs needed no company setting. A
// LATER migration that writes business rows runs with the policies already
// on, and must set the company itself as its first statement:
//   SELECT set_config('app.tenant_id', '<the-company-id>', true);
// (the owner role has BYPASSRLS today, so it would sail through anyway —
// set it regardless: the day the role loses that attribute, the migration
// must still write the right company, not fail or, worse, write nothing.)
//
// Runs on plain Node (v24 strips the types itself), NOT inside the Worker:
// migrations need a long-lived connection and file access, neither of which
// a request-scoped Worker should have. The Worker only ever reads the schema
// this script creates.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

// Show host/database only — never the password that rides in the URL.
function describeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return "(not a valid URL)";
  }
}

async function run(): Promise<void> {
  const fresh = process.argv.includes("--fresh");
  const statusOnly = process.argv.includes("--status");
  const useTestUrl = process.argv.includes("--test");
  const useDevUrl = process.argv.includes("--dev");

  // --fresh is only ever allowed against the TEST database: a reset that
  // pointed at the dev or production branch would destroy graded work, so
  // the destructive path and the test URL are one flag, not two.
  if (fresh && !useTestUrl) {
    console.error(
      "--fresh refuses to run without --test: it drops every table and may only\n" +
        "point at the disposable test database (TEST_DATABASE_URL).",
    );
    process.exit(1);
  }

  const urlKey = useTestUrl
    ? "TEST_DATABASE_URL"
    : useDevUrl
      ? "DEV_DATABASE_URL"
      : "DATABASE_URL";
  const connectionString = process.env[urlKey];
  if (!connectionString) {
    console.error(
      `${urlKey} is not set.\n` +
        "  Local:   put the URLs in .dev.vars (copy .dev.vars.example), then run the npm script again.\n" +
        "  Tests:   TEST_DATABASE_URL must point at a disposable Neon test branch.",
    );
    process.exit(1);
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("connection error", error.message));

  try {
    await client.connect();
    console.log(`Target: ${describeUrl(connectionString)}`);

    // Reset is destructive and exists ONLY so a test run can own a fresh
    // schema. The loud banner plus the separate npm script name are the
    // "ask first" gate: never point db:migrate:fresh at a database whose
    // data you care about.
    if (fresh) {
      console.warn(
        "\n*** --fresh: DROPPING every non-system schema on the test database above. ***\n" +
          "*** This deletes every table. --fresh only ever targets TEST_DATABASE_URL. ***\n",
      );
      // Drop EVERYTHING, not just public: migrations also create schemas of
      // their own (staging), and a reset that missed one would fail on the
      // first CREATE SCHEMA.
      await client.query(`
        DO $$
        DECLARE schema_name text;
        BEGIN
          FOR schema_name IN
            SELECT nspname FROM pg_namespace
             WHERE nspname NOT LIKE 'pg\\_%'
               AND nspname <> 'information_schema'
               AND nspname <> 'public'
          LOOP
            EXECUTE format('DROP SCHEMA %I CASCADE', schema_name);
          END LOOP;
        END $$;
        DROP SCHEMA IF EXISTS public CASCADE;
        CREATE SCHEMA public;`);
    }

    // The record of what has run: one row per migration file, applied once.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const applied = new Set(
      (
        await client.query<{ name: string }>(
          "SELECT name FROM schema_migrations",
        )
      ).rows.map((row) => row.name),
    );

    // Numbered files sort lexicographically: 0001, 0002, … 0010, 0011.
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    if (files.length === 0) {
      console.log("No migration files found in db/migrations/.");
      return;
    }

    let pending = 0;
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`  = ${file} (already applied)`);
        continue;
      }
      pending += 1;
      if (statusOnly) {
        console.log(`  … ${file} (PENDING)`);
        continue;
      }

      const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      // One transaction per file: the schema change and its record either
      // both land or neither does — a half-applied migration is the one
      // state no future run can reason about.
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
          file,
        ]);
        await client.query("COMMIT");
        console.log(`  + ${file} (applied)`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (statusOnly) {
      console.log(
        pending === 0
          ? "All migrations are applied."
          : `${pending} migration(s) pending.`,
      );
    } else {
      console.log(
        pending === 0
          ? "Nothing to do — schema is up to date."
          : `Applied ${pending} migration(s).`,
      );
    }
  } finally {
    await client.end().catch(() => {});
  }
}

run().catch((error: unknown) => {
  console.error(
    "Migration failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
