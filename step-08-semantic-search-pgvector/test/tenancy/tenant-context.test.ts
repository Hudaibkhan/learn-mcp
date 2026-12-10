// Prompt 3's negative tests: the tenant context must come from the
// VERIFIED token and the CURRENT database state — never from tool input —
// and every way of trying to break that must fail.
//
// Three refusals the step requires by name:
//   1. a removed member's token (the membership row is gone),
//   2. a demoted admin calling an admin tool (the row is still there,
//      but the role in it changed),
//   3. a tool argument that names another company (no tool may accept
//      an org_id or user_id as input).
//
// Plus the unit tests for the tenant-scoped helpers every later step
// builds on: tenantKey, tenantObjectName and TenantEnvelope.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { IdentityError, identityFromAuthInfo, resolveTenant } from "../../src/identity";
import {
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";
import { authInfoFor, callTool } from "../mcp-client";

// ── fixtures ───────────────────────────────────────────────────────────────
// Three people in D1's membership tables, inserted per test with fresh ids
// so files running in parallel cannot collide. Business rows live in Neon;
// these are sign-in rows — exactly where Better Auth keeps them.

const now = new Date().toISOString();

async function seedCompany(options: {
  userId: string;
  orgId: string;
  role: string;
}): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(options.userId, options.userId, `${options.userId}@test.local`, now, now),
    env.DB.prepare(
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
       VALUES (?, ?, ?, ?)`,
    ).bind(options.orgId, options.orgId, options.orgId, now),
    env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(`m_${options.userId}`, options.orgId, options.userId, options.role, now),
  ]);
}

describe("resolveTenant: membership and role are re-checked on every request", () => {
  it("resolves the five facts from the token's claims plus fresh database rows", async () => {
    const userId = "tc_resolved_user";
    const orgId = "tc_resolved_org";
    await seedCompany({ userId, orgId, role: "admin" });

    const identity = await resolveTenant(env, { sub: userId, org_id: orgId });
    expect(identity).toEqual({
      userId,
      orgId,
      role: "admin",
      // No tenants row yet → shared-tier with the shared binding, the safe
      // default (TENANCY.md §2): the router opens the shared database,
      // where row-level security is in front of every query.
      tier: "shared",
      binding: "HYPERDRIVE",
    });
  });

  it("REFUSES a removed member's token on the next call", async () => {
    const userId = "tc_removed_user";
    const orgId = "tc_removed_org";
    await seedCompany({ userId, orgId, role: "owner" });

    // The token still verifies — that is not what stops the call.
    const before = await resolveTenant(env, { sub: userId, org_id: orgId });
    expect(before.role).toBe("owner");

    // The admin removes them. The token's claims are unchanged; only the
    // database moved — and the database wins.
    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`)
      .bind(userId)
      .run();

    await expect(
      resolveTenant(env, { sub: userId, org_id: orgId }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 403 &&
        error.message.includes("no longer a member"),
      "expected a 403 IdentityError saying the membership is gone",
    );
  });

  it("REFUSES a token whose subject is missing (authentication, not authorization)", async () => {
    await expect(
      resolveTenant(env, { org_id: "tc_any_org" }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof IdentityError && error.status === 401,
      "expected a 401 IdentityError",
    );
  });

  it("REFUSES a token with no company claim, telling the user to reconnect", async () => {
    await expect(
      resolveTenant(env, { sub: "tc_no_org_user" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 403 &&
        error.message.includes("connect it again"),
      "expected a 403 IdentityError telling the user to connect again",
    );
  });

  it("reads a DEMOTED member's current role, not the one the token implies", async () => {
    const userId = "tc_demoted_user";
    const orgId = "tc_demoted_org";
    await seedCompany({ userId, orgId, role: "admin" });

    const asAdmin = await resolveTenant(env, { sub: userId, org_id: orgId });
    expect(asAdmin.role).toBe("admin");

    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`,
    )
      .bind(userId)
      .run();

    const asMember = await resolveTenant(env, { sub: userId, org_id: orgId });
    // Same token, same claims — a different answer, because the role is
    // read fresh every time (book lesson 18.14).
    expect(asMember.role).toBe("member");
  });

  it("reads the company's tier and binding from the tenants table, and refuses a bad pair", async () => {
    const userId = "tc_tier_user";
    const orgId = "tc_tier_org";
    await seedCompany({ userId, orgId, role: "owner" });

    // An explicit enterprise row → enterprise tier AND the enterprise
    // binding on the next call: the pair the router needs.
    await env.DB.prepare(
      `INSERT INTO "tenants" ("orgId", "tier", "binding") VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`,
    )
      .bind(orgId)
      .run();
    const enterprise = await resolveTenant(env, { sub: userId, org_id: orgId });
    expect(enterprise.tier).toBe("enterprise");
    expect(enterprise.binding).toBe("HYPERDRIVE_ENTERPRISE");

    // Belt 1: the CHECK constraint in migration 0002 refuses to even STORE
    // a tier outside the two known values — the typo never lands.
    await expect(
      env.DB.prepare(
        `UPDATE "tenants" SET "tier" = 'weird-tier' WHERE "orgId" = ?`,
      )
        .bind(orgId)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed: tier/);

    // Belt 2: resolveTenant still refuses an unknown tier, for the day a
    // constraint is dropped or a row arrives from a migration that predates
    // it — serving the request on some default connection is how a tier
    // typo becomes a cross-database leak. (ignore_check_constraints stands
    // in for that hypothetical weaker database.)
    await env.DB.prepare(`PRAGMA ignore_check_constraints = true`).run();
    await env.DB.prepare(
      `UPDATE "tenants" SET "tier" = 'weird-tier' WHERE "orgId" = ?`,
    )
      .bind(orgId)
      .run();
    await expect(
      resolveTenant(env, { sub: userId, org_id: orgId }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 500 &&
        error.message.includes("unknown isolation tier"),
      "expected a 500 refusal naming the unknown tier",
    );
    await env.DB.prepare(`PRAGMA ignore_check_constraints = false`).run();

    // Belt 3: a pair that passes EACH column's CHECK but does not belong
    // together (enterprise tier, shared binding) is refused too. The
    // binding is what the router opens, so a mismatch must resolve to a
    // 500, never to a guess about which database to use.
    await env.DB.prepare(
      `UPDATE "tenants" SET "tier" = 'enterprise', "binding" = 'HYPERDRIVE' WHERE "orgId" = ?`,
    )
      .bind(orgId)
      .run();
    await expect(
      resolveTenant(env, { sub: userId, org_id: orgId }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IdentityError &&
        error.status === 500 &&
        error.message.includes("cannot be chosen safely"),
      "expected a 500 refusal for a mismatched tier/binding pair",
    );
    await env.DB.prepare(`DELETE FROM "tenants" WHERE "orgId" = ?`)
      .bind(orgId)
      .run();
  });
});

describe("a demoted admin loses the admin tool on the next call", () => {
  it("refuses list_company_members after the role row changes", async () => {
    const userId = "tc_admin_tool_user";
    const orgId = "tc_admin_tool_org";
    await seedCompany({ userId, orgId, role: "owner" });

    // Resolve the way index.ts does after verifying the token, then hand
    // the context to the tool through the same AuthInfo channel production
    // uses — the tool sees exactly what the guard resolved.
    const asOwner = await resolveTenant(env, { sub: userId, org_id: orgId });
    const pass = await callTool(
      "list_company_members",
      {},
      1,
      authInfoFor(asOwner),
    );
    expect(pass.result?.isError, pass.result?.content[0]?.text).toBeUndefined();

    // Demote, then resolve AGAIN: a new request, a new lookup.
    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`,
    )
      .bind(userId)
      .run();
    const asMember = await resolveTenant(env, { sub: userId, org_id: orgId });

    const refused = await callTool(
      "list_company_members",
      {},
      2,
      authInfoFor(asMember),
    );
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content[0]?.text).toContain("403");
    expect(refused.result?.content[0]?.text).toContain("member");
  });
});

describe("no tool accepts a company or user id as input", () => {
  it("REFUSES a tool argument that names another company", async () => {
    // The caller's own company has no rows. The argument names the seeded
    // company, which has a year of them. If the argument were honoured,
    // the caller would see those rows — so an empty answer is the proof
    // that the token's company, not the argument, decided.
    const caller: TenantContext = {
      userId: "tc_arg_user",
      orgId: "org_arg_caller",
      role: "owner",
      tier: "shared",
      binding: "HYPERDRIVE",
    };

    const { result } = await callTool(
      "list_orders",
      { limit: 5, org_id: "demo-stockroom", orgId: "demo-stockroom" },
      1,
      authInfoFor(caller),
    );
    expect(result?.isError, result?.content[0]?.text).toBeUndefined();
    const orders = (result?.structuredContent as { orders: unknown[] }).orders;
    expect(orders).toHaveLength(0);

    // And the same argument from the RICH company returns ITS rows — the
    // argument never moved either caller across the line.
    const rich: TenantContext = {
      userId: "tc_arg_rich_user",
      orgId: "demo-stockroom",
      role: "owner",
      tier: "shared",
      binding: "HYPERDRIVE",
    };
    const second = await callTool(
      "list_orders",
      { limit: 5, org_id: "org_arg_caller" },
      2,
      authInfoFor(rich),
    );
    const richOrders = (second.result?.structuredContent as { orders: unknown[] })
      .orders;
    expect(richOrders.length).toBeGreaterThan(0);
  });

  it("lists no tool whose input schema has an org or user id property", async () => {
    // The structural version of the rule: walk every registered tool's
    // input schema and fail the day one grows an org_id/user_id input —
    // a review cannot catch what nobody remembers to look for.
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const { mcpHandler } = await import("../../src/mcp");
    const response = await mcpHandler.fetch(
      request as unknown as Parameters<typeof mcpHandler.fetch>[0],
      { authInfo: authInfoFor({
        userId: "tc_list_user",
        orgId: "demo-stockroom",
        role: "owner",
        tier: "shared",
        binding: "HYPERDRIVE",
      }) },
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
    expect(dataLine).toBeDefined();
    const message = JSON.parse(dataLine!.slice("data: ".length)) as {
      result: { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> };
    };

    const banned = /^(org|user|company|tenant)(_?id|Id|ID)?$/;
    const offenders = message.result.tools.filter((tool) =>
      Object.keys(tool.inputSchema?.properties ?? {}).some((property) =>
        banned.test(property),
      ),
    );
    expect(
      offenders.map((tool) => tool.name),
      "tools must take the company from the token, never from input",
    ).toEqual([]);
    // Sanity: the list is not empty, or the check above proves nothing.
    expect(message.result.tools.length).toBeGreaterThan(5);
  });
});

describe("identityFromAuthInfo: the AuthInfo channel carries all five facts", () => {
  it("reads a complete context back", () => {
    const context: TenantContext = {
      userId: "u1",
      orgId: "o1",
      role: "admin",
      tier: "enterprise",
      binding: "HYPERDRIVE_ENTERPRISE",
    };
    expect(identityFromAuthInfo({ extra: { identity: context } })).toEqual(context);
  });

  it("returns undefined when tier or binding is missing or mistyped — refusing rather than defaulting", () => {
    expect(
      identityFromAuthInfo({
        extra: { identity: { userId: "u", orgId: "o", role: "member" } },
      }),
    ).toBeUndefined();
    expect(
      identityFromAuthInfo({
        extra: {
          identity: { userId: "u", orgId: "o", role: "member", tier: "gold" },
        },
      }),
    ).toBeUndefined();
    // Valid tier, missing binding: the router would have nothing to route
    // on, so the context is unusable — refuse it instead of defaulting a
    // company to some database.
    expect(
      identityFromAuthInfo({
        extra: { identity: { userId: "u", orgId: "o", role: "member", tier: "shared" } },
      }),
    ).toBeUndefined();
    expect(identityFromAuthInfo(undefined)).toBeUndefined();
  });
});

describe("tenant-scoped helpers (unit)", () => {
  const ctx: TenantContext = {
    userId: "user_1",
    orgId: "org_1",
    role: "owner",
    tier: "shared",
    binding: "HYPERDRIVE",
  };

  it("tenantKey starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_1:settings");
    expect(tenantKey(ctx, "cache", "orders")).toBe("org:org_1:cache:orders");
    // Two companies, the same suffix → two keys that cannot collide.
    expect(tenantKey({ orgId: "org_2" }, "settings")).toBe("org:org_2:settings");
  });

  it("tenantKey fails closed on a missing company or an empty part", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/no company id/);
    // An empty part would make "org:x::y" — two different call sites
    // producing the same ambiguous key is exactly how caches leak.
    expect(() => tenantKey(ctx, "")).toThrow(/empty key part/);
  });

  it("tenantObjectName is built from the VERIFIED ids", () => {
    expect(tenantObjectName(ctx)).toBe("org:org_1:user:user_1");
    // A different user of the same company gets a different object…
    expect(tenantObjectName({ orgId: "org_1", userId: "user_2" })).toBe(
      "org:org_1:user:user_2",
    );
    // …and a different company's same-named user cannot collide.
    expect(tenantObjectName({ orgId: "org_2", userId: "user_1" })).toBe(
      "org:org_2:user:user_1",
    );
    expect(() => tenantObjectName({ orgId: "", userId: "u" })).toThrow(
      /verified company and user/,
    );
    expect(() => tenantObjectName({ orgId: "o", userId: "" })).toThrow(
      /verified company and user/,
    );
  });

  it("TenantEnvelope carries exactly { orgId, userId, requestId }", () => {
    const envelope = tenantEnvelope(ctx, "req_123");
    expect(envelope).toEqual({ orgId: "org_1", userId: "user_1", requestId: "req_123" });
    // A background handler that cannot re-check the caller's CURRENT rights
    // must never be started: refuse to build a partial envelope.
    expect(() => tenantEnvelope({ orgId: "org_1", userId: "" }, "r")).toThrow(
      /all required/,
    );
    expect(() => tenantEnvelope(ctx, "")).toThrow(/all required/);
  });
});
