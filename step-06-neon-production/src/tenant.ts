// forTenant — the ONE way any tool touches business data.
//
// Book lesson 19.8: row-level security filters every query, but only if
// the transaction knows WHICH company is asking. This helper is the single
// place that knowledge is written into the connection, so no tool can
// forget it and no query can see a company that was never set.
//
//   forTenant(ctx, async (client) => {
//     // every statement here runs as ctx.orgId's company,
//     // enforced by the database, not by the WHERE clauses
//   });
//
// WHY ONE HELPER (the step's words: "Add one forTenant(ctx, fn) helper …
// and make every tool use it"):
//   1. The company comes from ctx — the VERIFIED token's identity that
//      index.ts already checked — never from a tool argument. A model
//      cannot ask to be another company.
//   2. set_config binds the value as a PARAMETER, so a company id with a
//      quote in it can never become SQL.
//   3. `true` makes the setting TRANSACTION-LOCAL: it lives exactly as
//      long as this transaction, so the connection returns to Hyperdrive's
//      pool with the setting cleared — the NEXT request on that pooled
//      connection cannot inherit a company.
//   4. The transaction also gives every tool atomicity for free: a throw
//      anywhere rolls the whole unit of work back (create_order's header
//      and lines, or nothing).
//
// FAIL CLOSED, twice over: if ctx has no orgId this refuses to run, and
// even if a query somehow ran with no setting, current_setting(...) is
// NULL and every policy matches nothing — the database's own default is
// "no rows", not "all rows".

import type { Client } from "pg";
import { withDatabase, type QueryResult } from "./db";

// RequestIdentity (src/identity.ts) satisfies this — the helper needs
// nothing but the company. Tests can pass a bare { orgId }.
export type TenantContext = { orgId: string };

export async function forTenant<T>(
  ctx: TenantContext,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const orgId = ctx.orgId;
  if (!orgId) {
    // Refuse rather than open a transaction that would run with no company:
    // the queries would return nothing and the failure would look like
    // "no data" instead of "no identity".
    throw new Error("forTenant: the caller has no company id — refusing to run");
  }

  return withDatabase(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // ROLLBACK before the error escapes: half a unit of work is the one
      // state nothing downstream can reason about. end() still runs in
      // withDatabase's finally either way.
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

// The same scoping for one-off reads — tests and scripts that need to see
// exactly what a tool would see, without going through a tool call. Every
// statement still runs under the same policies as production.
export async function queryAsTenant<T>(
  orgId: string,
  sql: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  return forTenant({ orgId }, async (client) => {
    const result = await client.query(sql, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  });
}
