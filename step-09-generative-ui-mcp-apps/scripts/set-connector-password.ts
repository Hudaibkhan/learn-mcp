// Set the connector role's password — the one secret a migration must NOT
// contain, because migration files are committed to git.
//
//   npm run db:set-connector-password           apply to DATABASE_URL
//   npm run db:set-connector-password -- --dev   apply to DEV_DATABASE_URL
//   npm run db:set-connector-password -- --test  apply to TEST_DATABASE_URL
//   npm run db:set-connector-password -- --test-enterprise
//                               apply to TEST_ENTERPRISE_DATABASE_URL (the
//                               dedicated tier's disposable test branch)
//   npm run db:set-connector-password:all        apply to every tenant
//                                                database (shared + dedicated)
//
// The password comes from CONNECTOR_PASSWORD in the environment (.dev.vars
// locally). PostgreSQL does not allow query PARAMETERS in utility
// statements (`ALTER ROLE ... $1` is a syntax error — verified), so the
// value has to be written into the statement text. Neon's query history
// may therefore show this statement; the password is random, is used
// nowhere else, and lives in .dev.vars (git-ignored) — which is the same
// trade-off Neon's own docs describe when they say to set a first password
// with SQL and rotate it afterwards if needed.
//
// Roles are branch-scoped in Neon, so run this once per branch that the
// Worker or a test connects through: step-09 (production), step-09-dev
// (local) and the two test branches — global-setup.ts re-runs the two
// test flags before every test run, which is idempotent and means a brand
// new test branch never needs a manual step.

import { Client } from "pg";

function describeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return "(not a valid URL)";
  }
}

async function run(): Promise<void> {
  const useTestUrl = process.argv.includes("--test");
  const useTestEnterpriseUrl = process.argv.includes("--test-enterprise");
  const useDevUrl = process.argv.includes("--dev");
  const runAll = process.argv.includes("--all");
  if (useTestUrl && useTestEnterpriseUrl) {
    console.error("--test and --test-enterprise each pick one test database; use one.");
    process.exit(1);
  }
  const singleKey = useTestUrl
    ? "TEST_DATABASE_URL"
    : useTestEnterpriseUrl
      ? "TEST_ENTERPRISE_DATABASE_URL"
      : useDevUrl
        ? "DEV_DATABASE_URL"
        : "DATABASE_URL";
  // Same tenant list as db:migrate:all — every database the Worker can
  // reach needs the SAME password, because one CONNECTOR_PASSWORD is used
  // in every connection string.
  const keys = runAll
    ? ["DATABASE_URL", "ENTERPRISE_DATABASE_URL"]
    : [singleKey];
  const password = process.env.CONNECTOR_PASSWORD;

  if (!password || password.length < 12) {
    console.error(
      "CONNECTOR_PASSWORD is not set (or is shorter than 12 characters).\n" +
        "  Put it in .dev.vars next to DATABASE_URL. Generate one with, for example:\n" +
        "  PowerShell: -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 32 | ForEach-Object {[char]$_})",
    );
    process.exit(1);
  }

  for (const key of keys) {
    const connectionString = process.env[key];
    if (!connectionString) {
      console.error(
        `${key} is not set. Put it in .dev.vars first` +
          (key === "ENTERPRISE_DATABASE_URL"
            ? " (the enterprise branch's pooled endpoint — every tenant database needs the connector password)."
            : "."),
      );
      process.exit(1);
    }
    await setPassword(key, connectionString, password);
  }
}

async function setPassword(
  key: string,
  connectionString: string,
  password: string,
): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("connection error", error.message));

  try {
    await client.connect();
    console.log(`Target (${key}): ${describeUrl(connectionString)}`);

    // Utility statements cannot take parameters, so the value is escaped
    // and written into the text (see the header for why that is acceptable
    // here). The password is alphanumeric by construction; the escape is
    // there so a future password with a quote cannot break the statement.
    const escaped = password.replace(/'/g, "''");
    await client.query(
      `ALTER ROLE learn_mcp_connector WITH PASSWORD '${escaped}'`,
    );

    // Read the attribute back so the claim is verified, not assumed.
    const role = await client.query<{ rolbypassrls: boolean; rolcanlogin: boolean }>(
      "SELECT rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = 'learn_mcp_connector'",
    );
    if (role.rows.length === 0) {
      console.error(
        "learn_mcp_connector does not exist on this branch yet — run npm run db:migrate first.",
      );
      process.exit(1);
    }
    console.log(
      `Password set for learn_mcp_connector on ${describeUrl(connectionString)}\n` +
        `  rolcanlogin=${role.rows[0]!.rolcanlogin}  rolbypassrls=${role.rows[0]!.rolbypassrls}` +
        (role.rows[0]!.rolbypassrls ? "  <- FAIL: this role would skip RLS" : "  (RLS will apply)"),
    );
  } finally {
    await client.end().catch(() => {});
  }
}

run().catch((error: unknown) => {
  console.error(
    "Setting the connector password failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
