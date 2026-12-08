import { Client } from "pg";
// The Worker's bindings arrive through the official "cloudflare:workers"
// pattern — the same import src/server.ts uses — so every copy of this
// Worker reads the request's own env.
import { env } from "cloudflare:workers";

// ── The Neon connection ───────────────────────────────────────────────────
// Business data (sales) lives in Neon Postgres; sign-in data stays in D1.
//
// WHERE THE CONNECTION STRING COMES FROM, in order:
//
//   1. env.HYPERDRIVE.connectionString — production. Hyperdrive keeps a
//      pool of connections warm at the edge, so a tool call doesn't pay a
//      full TCP+TLS handshake to Neon every time (book lesson 19.17). The
//      binding's origin is the step-06 branch and the role is
//      learn_mcp_connector (migration 0005): read/write rows, no schema
//      changes, no BYPASSRLS.
//   2. env.DATABASE_URL — the test Worker only. Vitest has no Hyperdrive,
//      so the test config binds the disposable test branch's URL here.
//      Locally, `npm run dev` uses the Hyperdrive binding's local
//      connection string (an environment variable — never a password in
//      wrangler.jsonc), which points at the step-06-dev branch.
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

// The connection string for this request's environment, or a recoverable
// error naming exactly which knob is missing.
function connectionString(): string {
  const pooled = env.HYPERDRIVE?.connectionString;
  if (pooled) return pooled;
  if (env.DATABASE_URL) return env.DATABASE_URL;
  throw new Error(
    "No database connection is configured. Production needs the HYPERDRIVE binding; " +
      "tests bind DATABASE_URL; locally, set the Hyperdrive local connection string " +
      "(CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE) in your shell.",
  );
}

// Run one unit of work on a fresh connection. The client is ALWAYS closed
// (finally), and an 'error' listener is attached BEFORE connect(), because
// a drop can happen during the handshake too.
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

export async function withDatabase<T>(
  work: (client: Client) => Promise<T>,
): Promise<T> {
  return withConnection(connectionString(), work);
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
