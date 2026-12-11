import { Client } from "pg";
// The Worker's bindings arrive through the official "cloudflare:workers"
// pattern — the same import src/server.ts uses — so every copy of this
// Worker reads the request's own env.
import { env } from "cloudflare:workers";

// ── The Neon connection ───────────────────────────────────────────────────
// Business data (sales) lives in Neon Postgres; sign-in data stays in D1.
//
// THE TENANT ROUTER (step 7): this module owns the choice of DATABASE.
// A company's isolation tier was read from the tenants table before we
// got here (src/identity.ts), and it arrives as the name of a Hyperdrive
// binding — "HYPERDRIVE" for the shared tier, "HYPERDRIVE_ENTERPRISE"
// for a company with its own database. connectionString(binding) turns
// that name into the right connection string. Tools never see this: they
// call forTenant (src/tenant.ts), which asks withDatabase for whichever
// binding the tenant context carries. No tool code knows which tier it
// is using — that is the point of the router.
//
// WHERE THE CONNECTION STRING COMES FROM, in order:
//
//   1. env[binding].connectionString — production. Hyperdrive keeps a
//      pool of connections warm at the edge, so a tool call doesn't pay a
//      full TCP+TLS handshake to Neon every time (book lesson 19.17). Each
//      config's origin is that tier's Neon branch and the role is
//      learn_mcp_connector (migration 0005): read/write rows, no schema
//      changes, no BYPASSRLS.
//   2. env.DATABASE_URL / env.ENTERPRISE_DATABASE_URL — the test Worker
//      only, as a fallback if a binding is not emulated. Vitest binds the
//      disposable test branches here (see vitest.config.ts).
//      Locally, `npm run dev` uses the Hyperdrive binding's local
//      connection string (an environment variable — never a password in
//      cloudflare.config.ts), which points at the step-09-dev branch.
//
// The connection string is a SECRET (`.dev.vars` locally, a Wrangler secret
// in production) — never a plain var, never in git.
//
// One rule per connection, straight from the step's prompt: attach an error
// listener to EVERY Client. A Postgres connection can drop at any moment
// (Neon restarts, idle timeouts fire); without a listener that becomes an
// unhandled 'error' event and crashes the whole request with an opaque
// failure. With one, it is logged and the caller sees a recoverable tool
// error instead.
//
// A fresh Client per tool call is deliberate: Hyperdrive owns the underlying
// pool, so opening a Client is cheap — it borrows a pooled connection
// instead of dialling Neon. Each client does exactly one unit of work and
// closes.

export type QueryResult<T> = { rows: T[]; rowCount: number };

// The names of the two database bindings a company can be routed to —
// exactly the values the tenants table's CHECK allows (migration
// 0002_tenants) and the entries in cloudflare.config.ts's "hyperdrive" list.
// One type, so a typo in routing code fails the typecheck instead of
// opening the wrong database at runtime.
export type DatabaseBinding = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

// The connection string for this binding's environment, or a recoverable
// error naming exactly which knob is missing.
function connectionString(binding: DatabaseBinding): string {
  const hyperdrive =
    binding === "HYPERDRIVE_ENTERPRISE" ? env.HYPERDRIVE_ENTERPRISE : env.HYPERDRIVE;
  const pooled = hyperdrive?.connectionString;
  if (pooled) return pooled;
  // Test-Worker fallbacks (a miniflare emulation that is not configured):
  // the disposable test branch per tier, never dev or production. These two
  // arrive as plain env vars from the test config, and `cf workers types` only
  // puts them in the generated Env when it runs with a local .dev.vars —
  // never in CI — so read them through a widened view that typechecks both
  // ways.
  const extra = env as Env & {
    DATABASE_URL?: string;
    ENTERPRISE_DATABASE_URL?: string;
  };
  if (binding === "HYPERDRIVE" && extra.DATABASE_URL) return extra.DATABASE_URL;
  if (binding === "HYPERDRIVE_ENTERPRISE" && extra.ENTERPRISE_DATABASE_URL) {
    return extra.ENTERPRISE_DATABASE_URL;
  }
  throw new Error(
    `No database connection is configured for ${binding}. Production needs that Hyperdrive binding; ` +
      `tests bind the tier's test URL; locally, set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding} ` +
      "in your shell.",
  );
}

// Run one unit of work on the connection for this BINDING (the tenant
// router's decision, carried in the tenant context). The client is ALWAYS
// closed (finally), and an 'error' listener is attached BEFORE connect(),
// because a drop can happen during the handshake too.
//
// withConnection takes the URL explicitly so a test can open a DIFFERENT
// role's connection (test/query-check.test.ts deliberately runs queries as
// the owner, which bypasses row-level security, to check the queries
// themselves). Production code never calls it directly — it goes through
// withDatabase, and tools go through forTenant (src/tenant.ts).
export async function withConnection<T>(
  connectionString: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (error) => {
    // Logged, never rethrown: this event fires OUTSIDE the request's
    // await chain, so throwing here would be an unhandled error.
    console.error("neon connection error", error.message);
  });

  try {
    await client.connect();
    return await work(client);
  } finally {
    // end() on an already-broken connection rejects too — swallow that,
    // the original error (if any) is what the caller needs to see.
    await client.end().catch(() => {});
  }
}

// Open the database this company is routed to. The default is the shared
// tier: a caller with no routing information (a test helper, a script)
// gets row-level security in front of it, which is the safe default —
// full TenantContexts always carry their binding.
export async function withDatabase<T>(
  work: (client: Client) => Promise<T>,
  binding: DatabaseBinding = "HYPERDRIVE",
): Promise<T> {
  return withConnection(connectionString(binding), work);
}

// A single query with NO tenant setting — fine for catalogs (pg_roles,
// pg_class: row-level security does not apply to system catalogs), and
// nothing else. On a business table every policy matches nothing, so this
// returns zero rows by design: tools and business reads go through
// forTenant / queryAsTenant (src/tenant.ts) instead.
export async function query<T extends Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
): Promise<QueryResult<T>> {
  return withDatabase(async (client) => {
    const result = await client.query(sql, params as unknown[]);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  });
}
