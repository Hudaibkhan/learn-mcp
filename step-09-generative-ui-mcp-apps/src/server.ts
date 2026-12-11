import { McpServer } from "@modelcontextprotocol/server";
// The Worker's bindings (D1, and the Neon connection behind src/db.ts) are
// NOT handed to the factory — Cloudflare's official pattern is to import
// them from "cloudflare:workers", which always resolves to the current
// request's env.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listCompanyMembers, type TenantContext } from "./identity";
import { registerMemberTools } from "./members";
import { registerOrderTools } from "./orders";
import { registerPolicyDocTools } from "./policy-docs";
import { registerCompanyTools } from "./settings";
import { registerSalesTools } from "./sales";
import { registerSearchTools } from "./search";
import { requireAdmin, requireCaller, toolError } from "./toolkit";
import { registerWidgets } from "./widgets";

// Step 5 replaced the KV notes tools (steps 2-4) with sales data on Neon:
// the NOTES binding and every note tool, resource and prompt are gone. What
// remains is this factory, called once per request, holding nothing across
// requests — the verified caller of THIS request and the bindings of THIS
// request, never request data.

// The server FACTORY: called once per request, so nothing here survives the
// request. `identity` is who the access token says is calling (user,
// company, role), resolved by the auth guard before the request reaches
// this factory — tools read the company from here, never from input.
export function createMcpServer(
  identity?: TenantContext,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-09",
    version: "0.1.0",
  });

  // The three Neon-backed read-only tools (describe_schema,
  // answer_business_question, compare_designs) — fixed SQL, the caller's
  // company as the only parameter. See sales.ts.
  registerSalesTools(server, identity);

  // The production tools: list_orders (filters + cursor pagination)
  // and get_sales_summary (grouped totals) — pages and summaries sized for
  // a model's context, never whole tables. See orders.ts.
  registerOrderTools(server, identity);
  registerWidgets(server, identity);

  // Search by meaning (step 8): search_sales_policy (cite or abstain)
  // and find_products — the question embedded, then one fixed
  // nearest-neighbour query inside the tenant transaction. See search.ts.
  registerSearchTools(server, identity);

  // The admin-only write behind those searches (step 8): paste a
  // numbered policy document, get one embedded passage per rule,
  // replacing that document's previous version in one transaction.
  // See policy-docs.ts.
  registerPolicyDocTools(server, identity);

  // ── list_company_members (ADMIN-ONLY READ) ────────────────────────────
  // The tool where the caller's ROLE decides, not just their existence:
  // authentication proves who you are (the token), this tool adds
  // authorization — may you? The role is the one looked up fresh from
  // the membership table on this very request (identity.ts), so a demotion
  // takes effect on the next call, not when the access token expires.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the caller's company — name, email and role (owner, admin or member). Company admins and owners only: a member calling this tool gets a 403-style error. Use when the user asks who is on their team or who can approve something.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z
          .array(
            z.object({
              userId: z.string(),
              name: z.string(),
              email: z.string(),
              role: z.string().describe("owner, admin or member."),
              joinedAt: z
                .string()
                .describe("ISO 8601 UTC timestamp of when they joined."),
            }),
          )
          .describe("One entry per member, oldest first."),
        count: z.number().int().describe("Members in this company."),
      }),
      // Reads change nothing: safe to retry, safe to auto-approve — for a
      // caller who is an admin, which the handler below checks.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // AUTHORIZATION: the token proved who; this line decides whether who
      // may. owner and admin hold the same right in this bootcamp's roles —
      // the shared gate every admin tool uses (toolkit.ts).
      const denied = requireAdmin(who, "list_company_members");
      if (denied) return denied;

      try {
        // Company data is tenancy data: the query lives in the tenant
        // module (identity.ts), not here, and it is scoped to the caller's
        // company from the verified token — never from tool input.
        const members = await listCompanyMembers(env, who.orgId);
        const summary =
          members.length === 0
            ? "This company has no members yet."
            : `${members.length} member(s):\n${members
                .map(
                  (m) =>
                    `- ${m.name} <${m.email}> — ${m.role} (joined ${m.joinedAt})`,
                )
                .join("\n")}`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { members, count: members.length },
        };
      } catch (error) {
        return toolError(
          `Could not list company members (${error instanceof Error ? error.message : "unknown error"}). The members store may be briefly unavailable — try again.`,
        );
      }
    },
  );

  // The company tools (step 7, "Company settings and members"): which
  // company this connection speaks for, its settings — cached in KV under
  // the tenant key — and the admin-only writes. See settings.ts.
  registerCompanyTools(server, identity);

  // Invitations and removals, written through Better Auth's own adapter
  // with the caller's admin role checked first, plus the browser page an
  // invitee accepts on. See members.ts.
  registerMemberTools(server, identity);

  return server;
}
