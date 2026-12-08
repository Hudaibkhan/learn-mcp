import { Client } from "pg";
// The Worker's bindings arrive through the official "cloudflare:workers"
// pattern — the same import src/server.ts uses — so every copy of this
// Worker reads the request's own env.
import { env } from "cloudflare:workers";

// ── The Neon connection ───────────────────────────────────────────────────
// Business data (sales) lives in Neon Postgres; sign-in data stays in D1.
// The connection string is a SECRET (`.dev.vars` locally, `wrangler secret
// put DATABASE_URL` in production) — never a plain var, never in git.
//
// One rule per connection, straight from the step's prompt: attach an error
// listener to EVERY Client. A Postgres connection can drop at any moment
// (Neon restarts, idle timeouts fire); without a listener that becomes an
// unhandled 'error' event and crashes the whole request with an opaque
// failure. With one, it is logged and the caller sees a recoverable tool
// error instead.
//
// A fresh Client per tool call is deliberate at this step: there is no
// Hyperdrive yet (that arrives in step 6), so we open a short-lived
// connection, do exactly one unit of work, and close it. Neon's pooled
// endpoint makes that cheap.

export type QueryResult<T> = { rows: T[]; rowCount: number };

// Run one unit of work on a fresh connection. The client is ALWAYS closed
// (finally), and an 'error' listener is attached BEFORE connect(), because
// a drop can happen during the handshake too.
export async function withDatabase<T>(
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    // Recoverable, with the next step named — not an opaque crash.
    throw new Error(
      "DATABASE_URL is not configured. Set it in .dev.vars (local) or as a Wrangler secret (deployed).",
    );
  }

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

// The shape every tool uses: fixed SQL string in the code, values bound as
// parameters. The SQL never contains user input — that is what keeps the
// model from ever steering the query.
export async function query<T extends Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
): Promise<QueryResult<T>> {
  return withDatabase(async (client) => {
    const result = await client.query(sql, params as unknown[]);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  });
}
