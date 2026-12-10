// THE TENANT MODULE — the one place tenancy lives.
//
// Book lesson 18.10: the company comes from the VERIFIED token, never from
// what the model sends. This module holds the four facts every request is
// judged by — { orgId, userId, role, tier } — plus the helpers that turn
// those facts into names for everything the server stores or sends, and
// forTenant, the ONE way any tool touches business data.
//
// WHAT LIVES HERE AND WHY
//
//   TenantContext   the resolved tenancy of THIS request. Built once by
//                   src/identity.ts (the token's claims + a fresh
//                   membership lookup) and handed to every handler. No
//                   tool ever constructs one from its arguments.
//   tenantKey()     KV keys start with the company (org:<orgId>:...), so
//                   two companies can never share an entry.
//   tenantObjectName()  Durable Object names start the same way
//                   (org:<orgId>:user:<userId>), from the verified IDs.
//   TenantEnvelope  the { orgId, userId, requestId } carried by every
//                   queue message, Workflow run, task and event, so a
//                   handler that runs minutes later can re-check the
//                   caller's CURRENT rights before acting.
//   forTenant(ctx, fn)  the only way a tool touches business data: one
//                   transaction with the company set transaction-locally
//                   (see the long comment on forTenant below).

import type { Client } from "pg";
import { withDatabase, type DatabaseBinding, type QueryResult } from "./db";

// ── The tenant context ────────────────────────────────────────────────────
//
// tier decides WHERE the company's rows live (the tenant router in
// src/db.ts turns it into a binding): "shared" rows sit in the shared
// database behind row-level security; "enterprise" rows live in the
// company's own database. It is resolved from the tenants table on every
// request, never taken from tool input.
export type TenantTier = "shared" | "enterprise";

// The tenancy facts of ONE request, resolved once per request from the
// verified token (src/identity.ts) and passed to every handler.
export type TenantContext = {
  /** The company this token speaks for — from the token's org_id claim. */
  orgId: string;
  /** The user the token's `sub` names. */
  userId: string;
  /** The user's CURRENT role, read fresh from the membership table. */
  role: string;
  /** Where this company's rows live, read from the tenants table. */
  tier: TenantTier;
  /**
   * WHICH database the router opens for this company — the tenants table's
   * binding column, validated against tier in src/identity.ts (a mismatch
   * refuses the request rather than guessing). Tools receive it but never
   * branch on it: forTenant is the only code that reads it.
   */
  binding: DatabaseBinding;
};

// The minimum forTenant needs: it sets the company on the transaction and
// routes to the right database. Tests may pass a bare { orgId } — that
// defaults to the shared binding, the safe default — while production
// callers pass the full context.
export type TenantScope = {
  orgId: string;
  /** Omitted means the shared tier (row-level security in front). */
  binding?: DatabaseBinding;
};

// ── Tenant-scoped names ───────────────────────────────────────────────────
//
// Rule (book lesson 18.12): EVERY name the server stores or sends starts
// with the company. A bare key like "settings" would be shared by every
// company; org:<orgId>:settings cannot collide with another company's
// entry even if two companies pick the same suffix.

// A KV key scoped to one company: tenantKey(ctx, "settings") ->
// "org:<orgId>:settings". Parts are joined with ":", and an empty part is
// refused rather than silently producing an ambiguous key like
// "org:x::y" — a typo in a cache key is a cross-company bug waiting to
// happen.
export function tenantKey(ctx: TenantScope, ...parts: string[]): string {
  if (!ctx.orgId) {
    // Fail closed: a key with no company would be readable by everyone.
    throw new Error("tenantKey: the caller has no company id — refusing to build a key");
  }
  for (const part of parts) {
    if (part.length === 0) {
      throw new Error("tenantKey: empty key part refused — it would make the key ambiguous");
    }
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

// A Durable Object name scoped to one user of one company:
// tenantObjectName(ctx) -> "org:<orgId>:user:<userId>".
//
// Built from the VERIFIED IDs in the context (which came from the token
// and the membership table), never from anything a tool call supplied —
// a name a caller could choose would be a way to reach another company's
// object. Company-wide objects (a per-company rate limit, say) use
// tenantKey(ctx, "company") instead: same prefix, no user segment.
export function tenantObjectName(ctx: TenantScope & { userId: string }): string {
  if (!ctx.orgId || !ctx.userId) {
    throw new Error("tenantObjectName: needs a verified company and user — refusing to build a name");
  }
  return ["org", ctx.orgId, "user", ctx.userId].join(":");
}

// ── The tenant envelope ───────────────────────────────────────────────────
//
// What rides along with every piece of background work (queue messages
// from step 12, Workflow params from step 13, tasks from step 14, events
// from step 15). The handler re-checks the user's CURRENT membership and
// role before each consequential action, because the work may run long
// after the request that started it — and the user may have been removed
// or demoted since (book lesson 18.14).
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

// Build the envelope from this request's verified context. requestId ties
// the background work back to the call that started it for logs and audit.
export function tenantEnvelope(
  ctx: TenantScope & { userId: string },
  requestId: string,
): TenantEnvelope {
  if (!ctx.orgId || !ctx.userId || !requestId) {
    // An envelope missing any of the three cannot be re-checked later:
    // refuse to build it rather than send work nobody can judge.
    throw new Error(
      "tenantEnvelope: orgId, userId and requestId are all required — refusing to build the envelope",
    );
  }
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

// ── tenantCache — the ONE way the server uses KV ──────────────────────────
//
// Book lesson 18.12: a KV key starts with the company, so two companies
// can never share an entry. This wrapper enforces that AND sets the
// cache scope every caller-dependent answer needs:
//
//   { scope: "private", ttl: 30 }
//
// private means "only the caller's own company may be served this" —
// without it a shared cache could hand one company's cached answer to
// another (the cross-tenant test in test/tenancy/ catches exactly that).
//
// ttl: Cloudflare KV refuses an expirationTtl below 60 SECONDS, so a
// shorter window is impossible — which is why the real invalidation is
// clear-on-update (the writer deletes the key), with the TTL only as the
// backstop for changes made outside the tool (a console edit, a rollback).
// KV propagation is eventually consistent across edges anyway: the TTL is
// a ceiling on staleness, never a guarantee of freshness.
//
// Nothing else in the server may call env.KV directly: one helper, one
// rule, checked by tests instead of by review.
export const tenantCache = {
  async get<T>(env: { KV: KVNamespace }, ctx: TenantScope, key: string): Promise<T | null> {
    const entry = await env.KV.get(tenantKey(ctx, key), "json");
    return entry === null ? null : (entry as T);
  },
  async set(
    env: { KV: KVNamespace },
    ctx: TenantScope,
    key: string,
    value: unknown,
    options: { ttl: number },
  ): Promise<void> {
    const ttl = Math.max(options.ttl, 60); // KV's floor — see above.
    await env.KV.put(tenantKey(ctx, key), JSON.stringify(value), {
      expirationTtl: ttl,
      // Every entry is stored with its scope, so a future cache layer can
      // refuse to serve a private entry to anyone but its own caller.
      metadata: { scope: "private" },
    });
  },
  // What an update calls after writing: the writer's own invalidation,
  // the reason a cached answer never outlives the change that invalidates
  // it (within KV's propagation delay).
  async invalidate(
    env: { KV: KVNamespace },
    ctx: TenantScope,
    key: string,
  ): Promise<void> {
    await env.KV.delete(tenantKey(ctx, key));
  },
};

// ── forTenant — the ONE way any tool touches business data ────────────────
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

export async function forTenant<T>(
  ctx: TenantScope,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const orgId = ctx.orgId;
  if (!orgId) {
    // Refuse rather than open a transaction that would run with no company:
    // the queries would return nothing and the failure would look like
    // "no data" instead of "no identity".
    throw new Error("forTenant: the caller has no company id — refusing to run");
  }

  // THE ROUTER, in one line: ctx.binding (from the tenants table, via the
  // verified token) decides which database this transaction opens. The
  // work below never learns which — shared or dedicated, the code is the
  // same, and only the connection differs.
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
  }, ctx.binding);
}

// The same scoping for one-off reads — tests and scripts that need to see
// exactly what a tool would see, without going through a tool call. Every
// statement still runs under the same policies as production. binding
// defaults to the shared tier; a test reading a dedicated company's rows
// passes the enterprise binding, exactly as forTenant would.
export async function queryAsTenant<T>(
  orgId: string,
  sql: string,
  params: unknown[] = [],
  binding: DatabaseBinding = "HYPERDRIVE",
): Promise<QueryResult<T>> {
  return forTenant({ orgId, binding }, async (client) => {
    const result = await client.query(sql, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  });
}
