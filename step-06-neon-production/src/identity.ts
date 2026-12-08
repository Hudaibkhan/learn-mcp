// Who is calling: the principal every tool runs as.
//
// Three facts, three DIFFERENT sources — on purpose:
//
//   userId  the token's `sub`, signature-verified against the authorization
//           server's keys by requireMcpAuth before we are ever asked.
//   orgId   a claim OUR authorization server put into the token when it minted
//           it (see `claims.accessToken` in auth.ts). NEVER a tool argument:
//           a client that could pick the company could read another one.
//   role    looked up in the membership table on EVERY request, because a
//           demotion or removal must take effect on the next call — access
//           tokens live for hours, and revocation does not wait for expiry.
//
// This module is the seed of the step-7 tenant module: tools never read the
// database for tenancy themselves, they receive this.

export type RequestIdentity = {
  userId: string;
  orgId: string;
  role: string;
};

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
): RequestIdentity | undefined {
  const identity = authInfo?.extra?.identity;
  if (typeof identity !== "object" || identity === null) return undefined;
  const { userId, orgId, role } = identity as Record<string, unknown>;
  if (
    typeof userId !== "string" ||
    typeof orgId !== "string" ||
    typeof role !== "string"
  ) {
    return undefined;
  }
  return { userId, orgId, role };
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
// token decided. Lives beside resolveIdentity on purpose: company data is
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

// Turn the VERIFIED token's claims into this request's identity.
// Runs once per request, immediately after signature verification — and the
// role it returns is read fresh from the database, not from the token.
export async function resolveIdentity(
  env: Env,
  claims: { sub?: unknown; org_id?: unknown },
): Promise<RequestIdentity> {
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

  return { userId, orgId, role: member.role };
}
