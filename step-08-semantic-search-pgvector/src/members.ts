// Members: inviting people in and taking them out (book lesson 19.11 —
// every company keeps its own rules, starting with who belongs).
//
// WHY THESE TOOLS WRITE THROUGH BETTER AUTH'S ADAPTER DIRECTLY:
// The organization plugin's endpoints (createInvitation, removeMember)
// expect a signed-in BROWSER session — a cookie — and the connector's
// callers hold an OAuth access token instead. Rather than pretend the
// token is a cookie (it is not, and the session check would fail), the
// tools write the same rows the plugin would write, through the plugin's
// own database adapter, inside the caller's tenant context, checking the
// caller's admin role themselves. Same tables, same shape, no borrowed
// identity.
//
// THE LIMITATION THIS SERVER LIVES WITH (also written down in TENANCY.md):
// There is NO EMAIL DELIVERY here. invite_member cannot mail anyone — it
// returns an invitation LINK for the admin to pass along themselves. And
// because a link could be forwarded to a stranger, the accept page will
// only accept an invitation for a signed-in user whose VERIFIED email
// matches the one the invitation was written for. An unverified email is
// a claim, not an identity, and a claim must never place someone inside a
// company.

import { z } from "zod";
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { getAuth } from "./auth";
import type { TenantContext } from "./identity";
import { STYLE } from "./pages";
import { requireAdmin, requireCaller, toolError } from "./toolkit";

// Better Auth's database adapter — the one behind the organization
// plugin's own endpoints. `auth.$context` is the documented way to reach
// it (the instance does not expose `ctx` directly); awaiting it also
// waits for Better Auth's own initialization, so the first call in a
// cold Worker is no different from the last.
async function adapterFor(env: Env) {
  const context = await getAuth(env).$context;
  return context.adapter;
}

// How long an invitation stays valid. Seven days is long enough for a
// forwarded link to be acted on and short enough that a forgotten one
// does not linger as a live key to a company.
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "must be an email address like alice@example.com")
  .describe("The invitee's (or member's) email address.");

// ── the two tools ─────────────────────────────────────────────────────────

export function registerMemberTools(server: McpServer, identity: TenantContext | undefined): void {
  // ── invite_member (WRITE, admin only) ───────────────────────────────────
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to THIS company by email, as admin or member. Admins and owners only — a member gets a 403-style error. Returns an invitation LINK to share manually: this server sends no email. The invitee opens the link, signs in with an account whose VERIFIED email matches, and joins; they then reconnect the connector to work in this company. Inviting an address that is already invited returns the same link again. Use when the user asks to add or invite a teammate.",
      inputSchema: z.object({
        email: emailSchema,
        role: z
          .enum(["admin", "member"])
          .describe("The role the invitee gets on acceptance. Owner is not invitable."),
      }),
      outputSchema: z.object({
        invitationUrl: z.string().describe("The link to send the invitee yourself."),
        email: z.string(),
        role: z.string(),
        expiresAt: z.string().describe("ISO 8601 timestamp — valid for 7 days."),
        note: z.string().describe("The no-email limitation, in one line."),
      }),
      annotations: {
        readOnlyHint: false,
        // Creating an invitation changes state but grants nothing until
        // the invitee accepts — and it can be superseded by another
        // invitation for the same address.
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      const denied = requireAdmin(who, "invite_member");
      if (denied) return denied;

      try {
        const adapter = await adapterFor(env);

        // Already a member? Say so plainly instead of writing an
        // invitation that could never be accepted. The lookup is scoped to
        // the caller's company — another company's member with this email
        // is irrelevant and invisible here.
        const existing = await env.DB.prepare(
          `SELECT u."name" FROM "member" m
             JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ? AND LOWER(u."email") = ?`,
        )
          .bind(who.orgId, args.email)
          .first<{ name: string }>();
        if (existing) {
          return toolError(
            `${args.email} is already a member of this company (${existing.name}). Nothing was invited.`,
          );
        }

        // An unexpired pending invitation for this address already exists:
        // hand back the SAME link instead of stacking duplicates. (An
        // expired one is refreshed below — a stale link never blocks a
        // new one.)
        const pending = await adapter.findOne<{
          id: string;
          expiresAt: Date | string;
        }>({
          model: "invitation",
          where: [
            { field: "organizationId", value: who.orgId },
            { field: "email", value: args.email },
            { field: "status", value: "pending" },
          ],
        });

        const now = Date.now();
        if (pending && new Date(pending.expiresAt).getTime() > now) {
          return {
            content: [
              {
                type: "text",
                text: `${args.email} already has a pending invitation (${args.role}). Send them this link again:\n${invitationUrl(pending.id)}\n\nThis server sends no email — share the link yourself.`,
              },
            ],
            structuredContent: {
              invitationUrl: invitationUrl(pending.id),
              email: args.email,
              role: args.role,
              expiresAt: new Date(pending.expiresAt).toISOString(),
              note: "This server sends no email — share the link yourself.",
            },
          };
        }

        const expiresAt = new Date(now + INVITATION_TTL_MS);
        if (pending) {
          // Refresh the expired row in place: same invitation, new window.
          await adapter.update({
            model: "invitation",
            where: [{ field: "id", value: pending.id }],
            update: { expiresAt, role: args.role },
          });
        } else {
          // The row the plugin itself would have written — same columns
          // (see migrations/0001_auth_init.sql), written by the same
          // adapter, so the accept page and any future plugin code read
          // exactly what this tool wrote. NO id in the data: Better Auth's
          // adapter generates ids itself and ignores one handed to it —
          // the id the URL carries must be the one that was STORED, so it
          // comes back from create, never from us.
          const created = (await adapter.create({
            model: "invitation",
            data: {
              organizationId: who.orgId,
              email: args.email,
              role: args.role,
              status: "pending",
              expiresAt,
              createdAt: new Date(),
              inviterId: who.userId,
            },
          })) as { id?: string };
          if (!created?.id) {
            throw new Error("the invitation was written without an id — refusing to hand out a link that cannot work");
          }
          return invitationResult(created.id, args.email, args.role, expiresAt);
        }

        return invitationResult(pending.id, args.email, args.role, expiresAt);
      } catch (error) {
        return toolError(
          `Could not create the invitation (${error instanceof Error ? error.message : "unknown error"}). Nothing was invited — try again.`,
        );
      }
    },
  );

  // ── remove_member (WRITE, admin only) ───────────────────────────────────
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a member from THIS company by their email address. Admins and owners only — a member gets a 403-style error. Removal takes effect on the person's NEXT call: their existing access token still verifies, but the membership re-check refuses it. Use when the user asks to remove, offboard or revoke someone's access.",
      inputSchema: z.object({
        email: emailSchema.describe("The email of the member to remove from this company."),
      }),
      outputSchema: z.object({
        removed: z.object({
          email: z.string(),
          name: z.string(),
        }),
        effect: z.string().describe("When the removal takes effect."),
      }),
      annotations: {
        readOnlyHint: false,
        // Removing membership is the definition of destructive for this
        // company: the person loses their access (though an admin can
        // invite them back).
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      const denied = requireAdmin(who, "remove_member");
      if (denied) return denied;

      try {
        // Resolve the member INSIDE this company: the email is looked up
        // with the caller's verified org id, so the same address in
        // another company is a different person we cannot see, let alone
        // remove. No user id ever travels in tool input.
        const target = await env.DB.prepare(
          `SELECT m."id" AS "memberId", u."name", u."email"
             FROM "member" m
             JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ? AND LOWER(u."email") = ?`,
        )
          .bind(who.orgId, args.email)
          .first<{ memberId: string; name: string; email: string }>();

        if (!target) {
          return toolError(
            `No member of THIS company has the email ${args.email}. Nothing was removed — check the address, or list the members first.`,
          );
        }

        await (await adapterFor(env)).delete({
          model: "member",
          where: [{ field: "id", value: target.memberId }],
        });

        return {
          content: [
            {
              type: "text",
              text:
                `Removed ${target.name} <${target.email}> from this company. ` +
                `Their access ends on their NEXT call — the membership is re-checked on every request, so their current token stops working from then on.`,
            },
          ],
          structuredContent: {
            removed: { email: target.email, name: target.name },
            effect:
              "Effective on their next call: every request re-checks membership against the database.",
          },
        };
      } catch (error) {
        return toolError(
          `Could not remove the member (${error instanceof Error ? error.message : "unknown error"}). Nothing was removed — try again.`,
        );
      }
    },
  );
}

// The link the admin passes along by hand, built from the server's own
// base URL (BETTER_AUTH_URL: localhost under wrangler dev, the deployed
// https URL in production) — never a hard-coded host.
function invitationUrl(token: string): string {
  // Read through a widened view: `wrangler types` only includes this
  // .dev.vars key in the generated Env when it runs locally — never in CI.
  const base = ((env as Env & { BETTER_AUTH_URL?: string }).BETTER_AUTH_URL || "").replace(
    /\/+$/,
    "",
  );
  return `${base}/accept-invitation?token=${encodeURIComponent(token)}`;
}

// One shape for both ways an invitation leaves this tool: a brand-new row
// or an existing pending one refreshed. The link always carries the id the
// DATABASE holds.
function invitationResult(
  invitationId: string,
  email: string,
  role: string,
  expiresAt: Date,
) {
  const url = invitationUrl(invitationId);
  return {
    content: [
      {
        type: "text" as const,
        text:
          `Invited ${email} as ${role}. This server sends no email — send them this link yourself:\n${url}\n` +
          `It expires ${expiresAt.toISOString()}. They must sign in with that exact email (verified) to accept.`,
      },
    ],
    structuredContent: {
      invitationUrl: url,
      email,
      role,
      expiresAt: expiresAt.toISOString(),
      note: "This server sends no email — share the link yourself.",
    },
  };
}

// ── the accept flow (browser) ─────────────────────────────────────────────
//
// GET  /accept-invitation?token=…  the page (static HTML, reads its own
//                                  query, sets text — nothing interpolated)
// POST /accept-invitation          the action: session cookie in, member
//                                  row out, IF the emails match

type SessionUser = {
  id: string;
  email: string;
  emailVerified?: boolean | number;
};

// The signed-in user behind a browser request, or null. getSession reads
// the Better Auth session cookie from the request's own headers — this is
// exactly the browser session the plugin's endpoints would have required,
// which is why the tools above cannot use those endpoints and this page
// can.
async function sessionUser(request: Request, env: Env): Promise<SessionUser | null> {
  try {
    const session = await getAuth(env).api.getSession({ headers: request.headers });
    // Better Auth returns { user, session } directly; accept the wrapped
    // shape too, so a version bump that nests it does not silently break
    // the accept flow into "nobody is signed in".
    const record = session as { user?: SessionUser; data?: { user?: SessionUser } } | null;
    return record?.user ?? record?.data?.user ?? null;
  } catch {
    return null;
  }
}

// The page. Deliberately dumb: it shows who you are (or a sign-in link),
// and posts the token back on one click. Every dynamic value is written
// with textContent, so an invitation token in the URL can never become
// script (same rule as pages.ts).
export function acceptInvitationPage(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join company · Stockroom</title>
<style>${STYLE}</style>
<main>
  <h1>Join a company</h1>
  <p class="sub" id="sub">Checking your sign-in…</p>
  <div class="actions">
    <button class="primary" id="accept" type="button" hidden>Accept invitation</button>
    <a id="signIn" href="/sign-in" hidden><button type="button">Sign in first</button></a>
  </div>
  <p id="result"></p>
  <p id="err" role="alert"></p>
</main>
<script>
  (async function () {
    var token = new URLSearchParams(location.search).get("token") || "";
    var err = document.getElementById("err");
    var result = document.getElementById("result");
    if (!token) {
      document.getElementById("sub").textContent =
        "This link is missing its invitation token. Ask the admin for a fresh link.";
      return;
    }
    var session = await fetch("/api/auth/get-session").then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
    var user = session && session.user;
    if (!user) {
      document.getElementById("sub").textContent =
        "Sign in with the account whose email this invitation was sent to, then accept.";
      document.getElementById("signIn").hidden = false;
      return;
    }
    document.getElementById("sub").textContent =
      "Signed in as " + user.email + ". Accept to join the company.";
    var button = document.getElementById("accept");
    button.hidden = false;
    button.addEventListener("click", async function () {
      button.disabled = true;
      var res = await fetch("/accept-invitation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token }),
      }).catch(function () { return null; });
      var data = res ? await res.json().catch(function () { return null; }) : null;
      if (!res || !res.ok) {
        err.textContent = (data && data.error) ||
          "That did not work (" + (res ? res.status : "network") + "). Check you are signed in with the invited email.";
        button.disabled = false;
        return;
      }
      document.getElementById("sub").textContent =
        "You joined " + (data.organizationName || "the company") + " as " + (data.role || "member") + ".";
      button.hidden = true;
      result.textContent =
        "Next: open your MCP client and reconnect the Stockroom connector — your new connection will speak for this company.";
    });
  })();
</script>
</html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

// The action. Every refusal here is a real check, in order: signed in?
// token present? invitation exist, pending, unexpired? does the SIGNED-IN
// user's VERIFIED email match the invitation's? Only then does a member
// row get written — through the same adapter the plugin uses.
export async function acceptInvitationRequest(request: Request, env: Env): Promise<Response> {
  const fail = (status: number, error: string) => Response.json({ error }, { status });

  const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token : "";
  if (!token) return fail(400, "Missing invitation token.");

  const user = await sessionUser(request, env);
  if (!user) {
    return fail(401, "Sign in first, then accept the invitation from this page.");
  }

  try {
    const adapter = await adapterFor(env);

    const invitation = await adapter.findOne<{
      id: string;
      organizationId: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: Date | string;
    }>({
      model: "invitation",
      where: [{ field: "id", value: token }],
    });

    if (!invitation) return fail(404, "This invitation link is not valid.");
    if (invitation.status !== "pending") {
      return fail(410, `This invitation was already ${invitation.status}. Ask an admin for a new one.`);
    }
    if (new Date(invitation.expiresAt).getTime() < Date.now()) {
      return fail(410, "This invitation has expired. Ask an admin for a new one.");
    }

    // THE LIMITATION, enforced: no email is ever sent by this server, so
    // possession of the link proves nothing — only a signed-in account
    // whose VERIFIED email matches the invited address may join. An
    // unverified email is a claim anyone can type; a claim never places
    // someone inside a company.
    if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
      return fail(
        403,
        `This invitation is for ${invitation.email}, but you are signed in as ${user.email}. Sign in with the invited account, or ask for an invitation for this address.`,
      );
    }
    if (user.emailVerified !== true && user.emailVerified !== 1) {
      return fail(
        403,
        `The account ${user.email} has not verified its email, so it cannot accept invitations. Verify the email first, then accept.`,
      );
    }

    // Already a member (double click, or joined another way): say yes and
    // stop — accepting twice would write a duplicate membership.
    const already = await adapter.findOne({
      model: "member",
      where: [
        { field: "organizationId", value: invitation.organizationId },
        { field: "userId", value: user.id },
      ],
    });

    if (!already) {
      // The same row the plugin's accept endpoint would write — same
      // adapter, same model, inside THIS user's real identity. No id in
      // the data: the adapter generates ids itself (see invite_member).
      await adapter.create({
        model: "member",
        data: {
          organizationId: invitation.organizationId,
          userId: user.id,
          role: invitation.role ?? "member",
          createdAt: new Date(),
        },
      });
    }

    await adapter.update({
      model: "invitation",
      where: [{ field: "id", value: invitation.id }],
      update: { status: "accepted" },
    });

    const organization = await adapter.findOne<{ name: string }>({
      model: "organization",
      where: [{ field: "id", value: invitation.organizationId }],
    });

    return Response.json({
      ok: true,
      organizationName: organization?.name ?? "the company",
      role: invitation.role ?? "member",
    });
  } catch (error) {
    console.error("accept invitation failed", error);
    return fail(500, "Could not accept the invitation right now. Try again in a moment.");
  }
}
