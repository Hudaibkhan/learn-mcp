// Prompt 5's tests: the company tools (list_my_companies, settings,
// invite/accept/remove) — every one of them judged by the same question:
// did the VERIFIED token's company and role decide, or did something in
// the call try to decide instead?
//
// The three stories told here, in order:
//   1. SETTINGS — read through KV with a private per-company key, written
//      by admins only, invalidated by the writer itself, and never
//      crossing the company line (two companies, two currencies).
//   2. INVITATIONS — no email exists in this server, so the link is the
//      delivery; the accept page joins ONLY a signed-in, email-VERIFIED
//      account whose address matches the invitation.
//   3. REMOVAL — the member row goes away and the person's very NEXT
//      identity resolution is refused: access ends on the next call, not
//      when the token expires.

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../../src/auth";
import { resolveTenant, IdentityError } from "../../src/identity";
import { queryAsTenant, tenantKey } from "../../src/tenant";
import worker from "../../src/index";
import { authInfoFor, callTool } from "../mcp-client";
import type { TenantContext } from "../../src/tenant";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

// The handler's fetch expects an *incoming* Request; a Request we build is
// typed with the broader CfProperties union. Same object at runtime.
type IncomingFetchRequest = Parameters<typeof worker.fetch>[0];

// ── fixtures ───────────────────────────────────────────────────────────────
// Four companies in D1 (memberships, invitations and sessions are sign-in
// rows — Better Auth's own tables), fresh ids per run so a repeat run
// never collides with itself.

const now = () => new Date().toISOString();

async function seedCompany(options: {
  userId: string;
  orgId: string;
  role: string;
  email?: string;
}): Promise<void> {
  const email = options.email ?? `${options.userId}@ct.test`;
  // The organization only once: several people share one company in these
  // tests, and a second INSERT would trip the slug's unique constraint.
  const orgExists = await env.DB.prepare(`SELECT 1 FROM "organization" WHERE "id" = ?`)
    .bind(options.orgId)
    .first();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(options.userId, options.userId, email, now(), now()),
    ...(orgExists
      ? []
      : [
          env.DB.prepare(
            `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
             VALUES (?, ?, ?, ?)`,
          ).bind(options.orgId, options.orgId, options.orgId, now()),
        ]),
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(`m_${options.userId}`, options.orgId, options.userId, options.role, now()),
  ]);
}

// A browser person, created the way production creates one: a REAL
// sign-up over Better Auth's own HTTP handler, which returns the SIGNED
// session cookie (the raw token alone is not accepted — getSession
// verifies the signature with BETTER_AUTH_SECRET). Sign-up leaves the
// email UNVERIFIED, exactly like production; verifyEmail() below flips
// the flag the way the verification link would.
async function signUpBrowserUser(email: string): Promise<string> {
  const response = await getAuth(env).handler(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: email.split("@")[0], email, password: "Sup3rSecret!42" }),
    }),
  );
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie") ?? ""];
  const match = setCookies.join("\n").match(/better-auth\.session_token=([^;]+)/);
  if (response.status !== 200 || !match) {
    throw new Error(
      `sign-up for ${email} failed (${response.status}): ${(await response.text()).slice(0, 200)}`,
    );
  }
  return match[1]!;
}

// What the email-verification link would do — called only for the
// accounts whose tests expect a VERIFIED email.
async function verifyEmail(email: string): Promise<void> {
  await env.DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?`)
    .bind(email)
    .run();
}

function as(user: { userId: string; orgId: string; role: string }): TenantContext {
  return { ...user, tier: "shared" as const, binding: "HYPERDRIVE" as const };
}

async function accept(token: string | null, sessionToken?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sessionToken) headers.cookie = `better-auth.session_token=${sessionToken}`;
  return worker.fetch(
    new Request("http://127.0.0.1/accept-invitation", {
      method: "POST",
      headers,
      body: JSON.stringify(token === null ? {} : { token }),
    }) as unknown as IncomingFetchRequest,
    env,
    ctx,
  );
}

const CO_ONE = "ct_co_one";
const CO_TWO = "ct_co_two";
const CO_ROLES = "ct_co_roles";
const CO_INVITE = "ct_co_invite";

const oneOwner = { userId: "ct_one_owner", orgId: CO_ONE, role: "owner" };
const twoOwner = { userId: "ct_two_owner", orgId: CO_TWO, role: "owner" };
const admin = { userId: "ct_admin", orgId: CO_ROLES, role: "admin" };
const plain = { userId: "ct_plain", orgId: CO_ROLES, role: "member" };
const inviter = { userId: "ct_inviter", orgId: CO_INVITE, role: "owner" };
const inviteMember = { userId: "ct_invite_member", orgId: CO_INVITE, role: "member" };

beforeAll(async () => {
  // Wipe this file's OWN fixtures first: seeded people by their @ct.test
  // email, browser people the same way (their ids are generated by Better
  // Auth, so email is the only stable handle), companies by their ct_
  // prefix. Local D1 may still hold rows from a previous run, and every
  // test below assumes it is starting from nothing. Nothing outside
  // these patterns is touched — other test files keep their fixtures.
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM "session" WHERE "userId" IN
         (SELECT "id" FROM "user" WHERE "email" LIKE '%@ct.test')`,
    ),
    env.DB.prepare(
      `DELETE FROM "member" WHERE
         "userId" IN (SELECT "id" FROM "user" WHERE "email" LIKE '%@ct.test')
         OR "organizationId" LIKE 'ct_%'`,
    ),
    env.DB.prepare(`DELETE FROM "invitation" WHERE "organizationId" LIKE 'ct_%'`),
    env.DB.prepare(`DELETE FROM "user" WHERE "email" LIKE '%@ct.test'`),
    env.DB.prepare(`DELETE FROM "organization" WHERE "id" LIKE 'ct_%'`),
  ]);

  await seedCompany(oneOwner);
  await seedCompany(twoOwner);
  // oneOwner ALSO belongs to company two — list_my_companies must show
  // both and mark only CO_ONE as current (the token's company).
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind("m_ct_one_owner_b", CO_TWO, oneOwner.userId, "member", now())
    .run();

  await seedCompany(admin);
  await seedCompany(plain);
  await seedCompany(inviter);
  // The email the invite tests use is hyphenated, the user id is not —
  // say so explicitly instead of trusting the default derived from the id.
  await seedCompany({ ...inviteMember, email: "ct-invite-member@ct.test" });

  // Start every settings test from a known cache state: KV may still hold
  // this company's entry from a previous run, and "first read is a
  // database read" must be true, not hoped for.
  await env.KV.delete(tenantKey({ orgId: CO_ONE }, "settings"));
  await env.KV.delete(tenantKey({ orgId: CO_TWO }, "settings"));

  // And give CO_ONE real settings rows in Neon (seedCompany only writes
  // sign-in rows — business rows live here). The staleness test below
  // rewrites these behind the cache's back; an UPDATE against zero rows
  // would prove nothing.
  await queryAsTenant(
    CO_ONE,
    `INSERT INTO company_settings (org_id, "key", "value") VALUES
       ($1, 'currency', '"USD"'),
       ($1, 'fiscalYearStart', '"01-01"'),
       ($1, 'salesThreshold', '0')`,
    [CO_ONE],
  );
});

describe("list_my_companies: which company is this connection for", () => {
  it("lists the caller's own companies and marks the token's one current", async () => {
    const { result } = await callTool("list_my_companies", {}, 1, authInfoFor(as(oneOwner)));
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const structured = result!.structuredContent as {
      companies: Array<{ orgId: string; role: string; current: boolean }>;
      howToSwitch: string;
    };
    // Both memberships, nothing else — the WHERE clause is the caller
    // themselves, so another user's companies cannot appear here.
    expect(structured.companies.map((c) => c.orgId).sort()).toEqual([CO_ONE, CO_TWO]);
    expect(structured.companies.find((c) => c.orgId === CO_ONE)?.current).toBe(true);
    expect(structured.companies.find((c) => c.orgId === CO_TWO)?.current).toBe(false);
    // The tool explains switching instead of performing it: no tool
    // changes the company a token speaks for.
    expect(structured.howToSwitch).toMatch(/reconnect/i);
  });

  it("shows nothing but the caller's own memberships", async () => {
    const { result } = await callTool("list_my_companies", {}, 2, authInfoFor(as(plain)));
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const structured = result!.structuredContent as { companies: Array<{ orgId: string }> };
    expect(structured.companies.map((c) => c.orgId)).toEqual([CO_ROLES]);
  });
});

describe("get/update company settings: cached per company, written by admins", () => {
  it("returns defaults from the database on a cache miss, then serves from cache", async () => {
    const first = await callTool("get_company_settings", {}, 1, authInfoFor(as(oneOwner)));
    expect(first.result?.isError, first.result?.content[0]?.text).toBeUndefined();
    const one = first.result!.structuredContent as {
      settings: { currency: string; fiscalYearStart: string; salesThreshold: number };
      source: string;
    };
    expect(one.settings).toEqual({ currency: "USD", fiscalYearStart: "01-01", salesThreshold: 0 });
    expect(one.source).toBe("database");

    // Second read: the SAME answer, but from KV — the cache really sits
    // in front of the database, not beside it.
    const second = await callTool("get_company_settings", {}, 2, authInfoFor(as(oneOwner)));
    const two = second.result!.structuredContent as { source: string };
    expect(two.source).toBe("cache");
  });

  it("serves the cached value even when the database has moved (proving the cache is consulted)", async () => {
    // Write GBP straight into Neon, bypassing the tool. If the next read
    // still says USD, the cache — not the database — answered.
    await queryAsTenant(
      CO_ONE,
      `UPDATE company_settings SET value = '"GBP"' WHERE "key" = 'currency'`,
    );
    const cached = await callTool("get_company_settings", {}, 3, authInfoFor(as(oneOwner)));
    const read = cached.result!.structuredContent as {
      settings: { currency: string };
      source: string;
    };
    expect(read.source).toBe("cache");
    expect(read.settings.currency).toBe("USD");
  });

  it("an admin's update writes Neon AND invalidates the cache — the next read sees it", async () => {
    const update = await callTool(
      "update_company_settings",
      { currency: "CAD" },
      4,
      authInfoFor(as(oneOwner)),
    );
    expect(update.result?.isError, update.result?.content[0]?.text).toBeUndefined();
    const written = update.result!.structuredContent as {
      settings: { currency: string };
      updated: string[];
    };
    expect(written.settings.currency).toBe("CAD");
    expect(written.updated).toEqual(["currency"]);

    // The proof of invalidation: no KV delete would leave the old USD
    // answer sitting in the cache for up to a minute.
    const after = await callTool("get_company_settings", {}, 5, authInfoFor(as(oneOwner)));
    const read = after.result!.structuredContent as {
      settings: { currency: string };
      source: string;
    };
    expect(read.source).toBe("database");
    expect(read.settings.currency).toBe("CAD");
  });

  it("keeps two companies' settings and caches apart", async () => {
    const update = await callTool(
      "update_company_settings",
      { currency: "JPY" },
      6,
      authInfoFor(as(twoOwner)),
    );
    expect(update.result?.isError, update.result?.content[0]?.text).toBeUndefined();

    // Each company reads only its own rows (RLS) through only its own
    // cache key (tenantKey). A leak on either side would show the other
    // company's currency here.
    const one = await callTool("get_company_settings", {}, 7, authInfoFor(as(oneOwner)));
    const two = await callTool("get_company_settings", {}, 8, authInfoFor(as(twoOwner)));
    expect((one.result!.structuredContent as { settings: { currency: string } }).settings.currency)
      .toBe("CAD");
    expect((two.result!.structuredContent as { settings: { currency: string } }).settings.currency)
      .toBe("JPY");
  });

  it("REFUSES a member's update with a 403 that names their role", async () => {
    const { result } = await callTool(
      "update_company_settings",
      { currency: "EUR" },
      9,
      authInfoFor(as(plain)),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("403");
    expect(result?.content[0]?.text).toContain('"member"');
    // Nothing was written: the company's settings are untouched.
    const read = await callTool("get_company_settings", {}, 10, authInfoFor(as(plain)));
    const settings = (read.result!.structuredContent as { settings: { currency: string } }).settings;
    expect(settings.currency).toBe("USD");
  });

  it("refuses an update with no fields, and a malformed one at the schema", async () => {
    const empty = await callTool("update_company_settings", {}, 11, authInfoFor(as(oneOwner)));
    expect(empty.result?.isError).toBe(true);
    expect(empty.result?.content[0]?.text).toContain("at least one");

    const bad = await callTool(
      "update_company_settings",
      { currency: "dollars" },
      12,
      authInfoFor(as(oneOwner)),
    );
    expect(bad.result?.isError).toBe(true);
  });
});

describe("invite_member: the link is the delivery", () => {
  it("REFUSES a member's invitation with a 403", async () => {
    const { result } = await callTool(
      "invite_member",
      { email: "nobody@ct.test", role: "member" },
      1,
      authInfoFor(as(inviteMember)),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("403");
    expect(result?.content[0]?.text).toContain('"member"');
  });

  it("creates a pending invitation, returns the link, and says there is no email", async () => {
    const { result } = await callTool(
      "invite_member",
      { email: "ct-invited@ct.test", role: "member" },
      2,
      authInfoFor(as(inviter)),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const structured = result!.structuredContent as {
      invitationUrl: string;
      note: string;
      expiresAt: string;
    };
    expect(structured.invitationUrl).toContain("/accept-invitation?token=");
    expect(structured.note).toMatch(/no email/i);
    expect(new Date(structured.expiresAt).getTime()).toBeGreaterThan(Date.now());

    // The row Better Auth's own accept flow would read: right company,
    // right inviter (the verified caller), pending.
    const row = await env.DB.prepare(
      `SELECT "status", "inviterId", "role" FROM "invitation"
        WHERE "organizationId" = ? AND "email" = ?`,
    )
      .bind(CO_INVITE, "ct-invited@ct.test")
      .first<{ status: string; inviterId: string; role: string }>();
    expect(row).not.toBeNull();
    expect(row!.status).toBe("pending");
    expect(row!.inviterId).toBe(inviter.userId);
    expect(row!.role).toBe("member");
  });

  it("inviting the same address again returns the SAME link, not a second row", async () => {
    const before = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM "invitation" WHERE "organizationId" = ?`,
    )
      .bind(CO_INVITE)
      .first<{ n: number }>();

    const { result } = await callTool(
      "invite_member",
      { email: "ct-invited@ct.test", role: "member" },
      3,
      authInfoFor(as(inviter)),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();

    const after = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM "invitation" WHERE "organizationId" = ?`,
    )
      .bind(CO_INVITE)
      .first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
  });

  it("refuses to invite someone who is already a member", async () => {
    const { result } = await callTool(
      "invite_member",
      { email: "ct-invite-member@ct.test", role: "member" },
      4,
      authInfoFor(as(inviter)),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("already a member");
  });
});

describe("the accept page: verified email or no entry", () => {
  it("serves the page on GET", async () => {
    const response = await worker.fetch(
      new Request("http://127.0.0.1/accept-invitation?token=x") as unknown as IncomingFetchRequest,
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Join a company");
    expect(html).toContain("Accept invitation");
  });

  it("refuses a POST with no session (401) and one with no token (400)", async () => {
    const unauthenticated = await accept("any-token");
    expect(unauthenticated.status).toBe(401);

    const token = await signUpBrowserUser("ct-session@ct.test");
    const noToken = await accept(null, token);
    expect(noToken.status).toBe(400);
  });

  it("REFUSES a signed-in user whose email is not the invited one (403)", async () => {
    const wrongSession = await signUpBrowserUser("ct-wrong@ct.test");
    const invitation = await env.DB.prepare(
      `SELECT "id" FROM "invitation" WHERE "organizationId" = ? AND "email" = ?`,
    )
      .bind(CO_INVITE, "ct-invited@ct.test")
      .first<{ id: string }>();

    const response = await accept(invitation!.id, wrongSession);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("ct-invited@ct.test");
    expect(body.error).toContain("ct-wrong@ct.test");

    // And no membership appeared for the wrong person (looked up by
    // email — Better Auth generated the user's id, the test never sees it).
    const member = await env.DB.prepare(
      `SELECT 1 FROM "member" WHERE "organizationId" = ?
         AND "userId" = (SELECT "id" FROM "user" WHERE "email" = ?)`,
    )
      .bind(CO_INVITE, "ct-wrong@ct.test")
      .first();
    expect(member).toBeNull();
  });

  it("REFUSES an unverified email (403): a claim is not an identity", async () => {
    // A second invitation, for an address whose account never verified.
    await callTool(
      "invite_member",
      { email: "ct-unverified@ct.test", role: "member" },
      5,
      authInfoFor(as(inviter)),
    );
    // Sign-up leaves the email unverified, exactly as in production — no
    // verifyEmail() call here, that is the point of this test.
    const unverifiedSession = await signUpBrowserUser("ct-unverified@ct.test");
    const invitation = await env.DB.prepare(
      `SELECT "id" FROM "invitation" WHERE "organizationId" = ? AND "email" = ?`,
    )
      .bind(CO_INVITE, "ct-unverified@ct.test")
      .first<{ id: string }>();

    const response = await accept(invitation!.id, unverifiedSession);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/verif/i);
  });

  it("ACCEPTS the invited, verified account — membership appears, invitation is spent", async () => {
    const invitedSession = await signUpBrowserUser("ct-invited@ct.test");
    await verifyEmail("ct-invited@ct.test");
    const invitation = await env.DB.prepare(
      `SELECT "id" FROM "invitation" WHERE "organizationId" = ? AND "email" = ?`,
    )
      .bind(CO_INVITE, "ct-invited@ct.test")
      .first<{ id: string }>();

    const response = await accept(invitation!.id, invitedSession);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; role: string; organizationName: string };
    expect(body.ok).toBe(true);
    expect(body.role).toBe("member");

    const member = await env.DB.prepare(
      `SELECT "role" FROM "member" WHERE "organizationId" = ?
         AND "userId" = (SELECT "id" FROM "user" WHERE "email" = ?)`,
    )
      .bind(CO_INVITE, "ct-invited@ct.test")
      .first<{ role: string }>();
    expect(member?.role).toBe("member");

    const spent = await env.DB.prepare(`SELECT "status" FROM "invitation" WHERE "id" = ?`)
      .bind(invitation!.id)
      .first<{ status: string }>();
    expect(spent?.status).toBe("accepted");

    // A second POST finds the invitation already accepted: 410, and the
    // membership is not written twice.
    const again = await accept(invitation!.id, invitedSession);
    expect(again.status).toBe(410);
  });
});

describe("removal: access ends on the very next call", () => {
  // Better Auth generated the invitee's user id during sign-up, so the
  // tests look it up by the one handle they do know: the email.
  const invitedUserId = async () => {
    const row = await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?`)
      .bind("ct-invited@ct.test")
      .first<{ id: string }>();
    if (!row) throw new Error("the invited user is missing from D1");
    return row.id;
  };

  it("the accepted member can resolve their identity — until they are removed", async () => {
    // The invitee, now a member: identity resolution succeeds with the
    // role the invitation granted.
    const before = await resolveTenant(env, {
      sub: await invitedUserId(),
      org_id: CO_INVITE,
    });
    expect(before.role).toBe("member");
    expect(before.orgId).toBe(CO_INVITE);
  });

  it("REFUSES a member's remove_member with a 403", async () => {
    const { result } = await callTool(
      "remove_member",
      { email: "ct-invited@ct.test" },
      1,
      authInfoFor(as(inviteMember)),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("403");
  });

  it("an admin removes them, and their NEXT identity resolution is refused", async () => {
    const { result } = await callTool(
      "remove_member",
      { email: "ct-invited@ct.test" },
      2,
      authInfoFor(as(inviter)),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const structured = result!.structuredContent as {
      removed: { email: string };
      effect: string;
    };
    expect(structured.removed.email).toBe("ct-invited@ct.test");
    expect(structured.effect).toMatch(/next call/i);

    // THE POINT OF THE STEP: the old token still verifies — nothing
    // expired — but the membership is re-checked on every request, so the
    // next resolution refuses it.
    await expect(
      resolveTenant(env, { sub: await invitedUserId(), org_id: CO_INVITE }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 403 &&
        error.message.includes("no longer a member"),
      "expected a 403 saying the membership is gone",
    );
  });

  it("removing an address that is not in THIS company refuses without touching anything", async () => {
    const { result } = await callTool(
      "remove_member",
      { email: "stranger@elsewhere.test" },
      3,
      authInfoFor(as(inviter)),
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("No member of THIS company");

    // The admin is still there — the refusal removed nothing.
    const adminRow = await env.DB.prepare(
      `SELECT 1 FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(CO_INVITE, inviter.userId)
      .first();
    expect(adminRow).not.toBeNull();
  });
});
