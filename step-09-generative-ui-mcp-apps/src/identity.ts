// Who is calling: the tenant context every tool runs as.
//
// Five facts, three DIFFERENT sources — on purpose:
//
//   userId  the token's `sub`, signature-verified against the authorization
//           server's keys by requireMcpAuth before we are ever asked.
//   orgId   a claim OUR authorization server put into the token when it minted
//           it (see `claims.accessToken` in auth.ts). NEVER a tool argument:
//           a client that could pick the company could read another one.
//   role    looked up in the membership table on EVERY request, because a
//           demotion or removal must take effect on the next call — access
//           tokens live for hours, and revocation does not wait for expiry.
//   tier    read from the tenants table on EVERY request: the isolation
//           tier says how this company's rows are kept apart, and a tier
//           change must apply to the next call too.
//   binding read from the same row and checked against tier: the NAME of
//           the Hyperdrive binding the tenant router opens for this
//           company ("HYPERDRIVE" or "HYPERDRIVE_ENTERPRISE"). A pair that
//           does not belong together refuses the request instead of
//           guessing which database to open.
//
// resolveTenant is called ONCE per request, immediately after signature
// verification (index.ts), and its result is handed to every tool,
// resource and prompt handler through AuthInfo.extra — so no handler
// ever derives any of these facts itself, and no tool may accept an
// org_id or user_id as input.

import type { DatabaseBinding } from "./db";
import type { TenantContext, TenantTier } from "./tenant";

// Re-exported so handlers and tests can import the context from the
// module that resolves it — one type, one home (src/tenant.ts).
export type { TenantContext, TenantTier } from "./tenant";

// A refusal that carries an HTTP status (401/403), so index.ts can answer
// with the right code instead of a generic 500.
export class IdentityError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "IdentityError";
    this.status = status;
  }
}

// Read the identity the guard stamped into this request's AuthInfo.
// Returns undefined when a request reaches the factory without one (a bare
// server in a test, a future refactor) — tools then refuse rather than run
// with nobody behind them.
export function identityFromAuthInfo(
  authInfo: { extra?: Record<string, unknown> } | undefined,
): TenantContext | undefined {
  const identity = authInfo?.extra?.identity;
  if (typeof identity !== "object" || identity === null) return undefined;
  const { userId, orgId, role, tier, binding } = identity as Record<string, unknown>;
  if (
    typeof userId !== "string" ||
    typeof orgId !== "string" ||
    typeof role !== "string" ||
    (tier !== "shared" && tier !== "enterprise") ||
    (binding !== "HYPERDRIVE" && binding !== "HYPERDRIVE_ENTERPRISE")
  ) {
    return undefined;
  }
  return { userId, orgId, role, tier, binding };
}

// One member of a company, as list_company_members returns them.
export type CompanyMember = {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
};

// The members of ONE company — scoped by orgId, which the caller's verified
// token decided. Lives beside resolveTenant on purpose: company data is
// tenancy data, so the query sits in the tenant module and the tools never
// touch the database for tenancy themselves.
export async function listCompanyMembers(
  env: Env,
  orgId: string,
): Promise<CompanyMember[]> {
  const page = await env.DB.prepare(
    `SELECT u."id" AS "userId", u."name", u."email", m."role", m."createdAt" AS "joinedAt"
       FROM "member" m
       JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ?
      ORDER BY m."createdAt" ASC`,
  )
    .bind(orgId)
    .all<CompanyMember>();
  return page.results;
}

// Turn the VERIFIED token's claims into this request's tenant context.
// Runs once per request, immediately after signature verification — and
// the role and tier it returns are read fresh from the database, not from
// the token.
export async function resolveTenant(
  env: Env,
  claims: { sub?: unknown; org_id?: unknown },
): Promise<TenantContext> {
  const userId = claims.sub;
  if (typeof userId !== "string" || userId.length === 0) {
    // requireMcpAuth verifies the signature either way; a token without a
    // subject is not usable as a principal, so it is an authentication
    // failure, not an authorization one.
    throw new IdentityError(401, "The access token has no subject (sub).");
  }

  // The company the user was signed in to when this token was issued.
  const orgId = claims.org_id;
  if (typeof orgId !== "string" || orgId.length === 0) {
    throw new IdentityError(
      403,
      "This access token carries no company. Disconnect the connector and connect it again so a company-bound token is issued.",
    );
  }

  // The CURRENT role: one indexed lookup of the membership row. No row means
  // the user was removed from the company since the token was minted — the
  // next call after a removal must fail, which is exactly now.
  const member = await env.DB.prepare(
    `SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`,
  )
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!member) {
    throw new IdentityError(
      403,
      "You are no longer a member of the company this token was issued for. Ask an admin to restore your access, then reconnect.",
    );
  }

  // The CURRENT isolation tier AND routing binding: which database the
  // router opens. Both come from the tenants table's row, because the row
  // is the only place the pair can be made consistent — a company that is
  // not in the table yet is shared-tier with the shared binding, the
  // default every company starts on (TENANCY.md §2), and the only pair
  // whose absence is safe: shared-tier routing keeps row-level security in
  // front of every query. Fail closed the other way: a typo'd tier or
  // binding, or a pair that does not belong together, must never open some
  // other database, so anything but one of the two known pairs is refused.
  const row = await env.DB.prepare(
    `SELECT "tier", "binding" FROM "tenants" WHERE "orgId" = ?`,
  )
    .bind(orgId)
    .first<{ tier: string; binding: string }>();

  let tier: TenantTier;
  let binding: DatabaseBinding;
  if (row === null) {
    tier = "shared";
    binding = "HYPERDRIVE";
  } else if (row.tier === "shared" && row.binding === "HYPERDRIVE") {
    tier = "shared";
    binding = "HYPERDRIVE";
  } else if (row.tier === "enterprise" && row.binding === "HYPERDRIVE_ENTERPRISE") {
    tier = "enterprise";
    binding = "HYPERDRIVE_ENTERPRISE";
  } else {
    throw new IdentityError(
      500,
      "This company has an unknown isolation tier or an inconsistent tier/binding pair, so its " +
        "database cannot be chosen safely. Fix the tenants table before serving requests for it.",
    );
  }

  return { userId, orgId, role: member.role, tier, binding };
}
