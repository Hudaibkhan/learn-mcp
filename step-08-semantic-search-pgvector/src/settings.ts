// Company settings: what THIS company has decided about its own data —
// currency, fiscal year start, sales threshold (book lesson 19.11: every
// company keeps its own rules without per-company code).
//
// Three tools, three tenancy decisions:
//
//   list_my_companies       read-only; lists the companies the CALLER
//                           belongs to (from D1, by their verified user
//                           id) and marks the one this token speaks for.
//                           It answers "which company am I in?" — no tool
//                           ever switches the company a token speaks for;
//                           switching means reconnecting the connector.
//   get_company_settings    read; Neon under row-level security, cached
//                           in Workers KV under tenantKey(ctx, "settings")
//                           with a private cache scope.
//   update_company_settings WRITE, admin only; upserts into Neon inside
//                           one forTenant transaction, then INVALIDATES
//                           the cache key — the writer's own invalidation
//                           is what keeps a cached answer from outliving
//                           the change (KV's TTL is only the backstop).

import { z } from "zod";
import { env } from "cloudflare:workers";
import type { TenantContext } from "./identity";
import { forTenant, tenantCache, type TenantScope } from "./tenant";
import { requireAdmin, requireCaller, toolError } from "./toolkit";
import type { McpServer } from "@modelcontextprotocol/server";

// ── the settings themselves ───────────────────────────────────────────────

// The three settings the README names, each with its own validation so a
// typo is refused at the tool boundary instead of stored:
//   currency        ISO 4217 alpha-3, uppercase (USD, EUR, SGD)
//   fiscalYearStart the month-day the company's fiscal year begins (04-01)
//   salesThreshold  a number of orders (or whatever the model is counting)
//                   at or below which sales are considered low; 0 = off
//
// Defined once as three fields, composed into the full schema below and
// into the update tool's partial input — one definition, no drift. (The
// update tool takes a plain object of optionals rather than a refined
// schema: a .refine() cannot be expressed in JSON Schema, and tools/list
// must be able to publish every tool's input schema.)
const currencyField = z
  .string()
  .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO code like USD")
  .describe("ISO 4217 alpha-3 code, uppercase — USD, EUR, SGD.");

const fiscalYearStartField = z
  .string()
  .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "fiscalYearStart must be MM-DD, e.g. 04-01")
  .describe("Month-day the fiscal year begins, MM-DD — 01-01 or 04-01.");

const salesThresholdField = z
  .number()
  .min(0)
  .int()
  .describe("Low-sales threshold; 0 disables the flag.");

export const settingsSchema = z.object({
  currency: currencyField,
  fiscalYearStart: fiscalYearStartField,
  salesThreshold: salesThresholdField,
});

export type CompanySettings = z.infer<typeof settingsSchema>;

// The answer for a company that has never saved anything: complete, so
// the model never has to handle a half-object. The demo company's rows
// (if any) override these per key.
const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: "01-01",
  salesThreshold: 0,
};

// One company's stored settings, read inside the tenant's transaction.
// The FULL scope goes in — orgId AND binding — because the router needs
// the binding: an enterprise company's settings rows live in its own
// database, and a read that dropped the binding would silently open the
// shared one and report defaults instead (found by test/tenancy/cross-tenant).
async function readSettingsFromDatabase(ctx: TenantScope): Promise<CompanySettings> {
  return forTenant(ctx, async (client) => {
    const result = await client.query<{ key: string; value: unknown }>(
      `SELECT "key", "value" FROM company_settings`,
    );
    const settings: CompanySettings = { ...DEFAULT_SETTINGS };
    for (const row of result.rows) {
      if (row.key === "currency" && typeof row.value === "string") settings.currency = row.value;
      else if (row.key === "fiscalYearStart" && typeof row.value === "string")
        settings.fiscalYearStart = row.value;
      else if (row.key === "salesThreshold" && typeof row.value === "number")
        settings.salesThreshold = row.value;
    }
    return settings;
  });
}

// The cached read: KV first, database second (and cache the answer).
// `source` says which served this call, so a test can prove the cache is
// really in front instead of trusting the comment.
async function readSettings(
  ctx: TenantContext,
): Promise<{ settings: CompanySettings; source: "cache" | "database" }> {
  const cached = await tenantCache.get<CompanySettings>(env, ctx, "settings");
  if (cached !== null) return { settings: cached, source: "cache" };
  const settings = await readSettingsFromDatabase(ctx);
  await tenantCache.set(env, ctx, "settings", settings, { ttl: 60 });
  return { settings, source: "database" };
}

// ── registration ──────────────────────────────────────────────────────────
// (Owner and admin hold the same right in this bootcamp's roles — the
// shared gate is requireAdmin in toolkit.ts beside requireCaller, so every
// admin tool refuses the same way.)

export function registerCompanyTools(server: McpServer, identity: TenantContext | undefined): void {
  // ── list_my_companies (READ) ────────────────────────────────────────────
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the SIGNED-IN USER belongs to, with their role in each, marking the one the current connection speaks for. Takes no input: the list comes from the user's memberships, never from arguments. To work in another company the user must reconnect the connector while signed in to that company — no tool switches the company a connection speaks for. Use when the user asks which company they are in, which companies they have, or how to switch.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z
          .array(
            z.object({
              orgId: z.string().describe("The company's id."),
              name: z.string(),
              role: z.string().describe("owner, admin or member."),
              current: z
                .boolean()
                .describe("True for the company THIS connection's token speaks for."),
            }),
          )
          .describe("Every company the user is a member of, oldest membership first."),
        howToSwitch: z
          .string()
          .describe("The one-line instruction to give the user about switching companies."),
      }),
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
      try {
        // Scoped by the VERIFIED user id from the token — never an input.
        // One company's list can never contain another user's companies
        // because the WHERE clause is the caller themselves.
        const page = await env.DB.prepare(
          `SELECT o."id" AS orgId, o."name", m."role"
             FROM "member" m
             JOIN "organization" o ON o."id" = m."organizationId"
            WHERE m."userId" = ?
            ORDER BY m."createdAt" ASC`,
        )
          .bind(who.userId)
          .all<{ orgId: string; name: string; role: string }>();

        const companies = page.results.map((row) => ({
          ...row,
          current: row.orgId === who.orgId,
        }));
        const summary =
          companies.length === 0
            ? "You belong to no company — reconnect the connector after signing in."
            : `Connected to: ${companies.find((c) => c.current)?.name ?? who.orgId}\n` +
              companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← current" : ""}`).join("\n");
        return {
          content: [
            {
              type: "text",
              text: summary + "\n\nTo work in another company: open the MCP client, disconnect, and reconnect it while signed in to that company in this server's browser pages. No tool can switch the company this connection speaks for.",
            },
          ],
          structuredContent: {
            companies,
            howToSwitch:
              "Disconnect and reconnect the connector while signed in to the other company — the token carries the company it was issued for.",
          },
        };
      } catch (error) {
        return toolError(
          `Could not list your companies (${error instanceof Error ? error.message : "unknown error"}). Try again in a moment.`,
        );
      }
    },
  );

  // ── get_company_settings (READ, cached) ─────────────────────────────────
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read THIS company's settings: currency, fiscal year start and sales threshold. Returns defaults if the company never saved any. Read-only and cached for a minute, so a value just changed by an admin may take a moment to appear. Use when the user asks about their company's configuration, currency or fiscal year.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        settings: settingsSchema,
        source: z
          .enum(["cache", "database"])
          .describe("Whether this answer came from the KV cache or the database."),
      }),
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
      try {
        const { settings, source } = await readSettings(who);
        return {
          content: [
            {
              type: "text",
              text:
                `Currency: ${settings.currency}, fiscal year starts ${settings.fiscalYearStart}, ` +
                `low-sales threshold ${settings.salesThreshold}${source === "cache" ? " (cached)" : ""}.`,
            },
          ],
          structuredContent: { settings, source },
        };
      } catch (error) {
        return toolError(
          `Could not read company settings (${error instanceof Error ? error.message : "unknown error"}). Try again in a moment.`,
        );
      }
    },
  );

  // ── update_company_settings (WRITE, admin only) ─────────────────────────
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Update THIS company's settings (currency, fiscal year start, sales threshold). Admins and owners only — a member gets a 403-style error. Provide at least one field; omitted fields keep their value. The change is written to the company's own rows and the cache is cleared so the next read sees it. Use when the user asks to change their company's currency, fiscal year or sales threshold.",
      inputSchema: z.object({
        currency: currencyField.optional(),
        fiscalYearStart: fiscalYearStartField.optional(),
        salesThreshold: salesThresholdField.optional(),
      }),
      outputSchema: z.object({
        settings: settingsSchema.describe("The full settings after the update."),
        updated: z
          .array(z.string())
          .describe("The names of the fields that were written."),
      }),
      annotations: {
        readOnlyHint: false,
        // A write, but not a destructive one: every field can be set back,
        // and nothing is deleted.
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;

      // AUTHORIZATION before any write: who the token proved, may they?
      const denied = requireAdmin(who, "update_company_settings");
      if (denied) return denied;

      const updated = (
        ["currency", "fiscalYearStart", "salesThreshold"] as const
      ).filter((key) => args[key] !== undefined);

      // "At least one field" — checked here rather than in the schema, so
      // the input schema stays a plain object that tools/list can publish
      // as JSON Schema (a .refine() has no JSON-Schema form).
      if (updated.length === 0) {
        return toolError(
          "Nothing to update: provide at least one of currency, fiscalYearStart or salesThreshold.",
        );
      }

      try {
        // One transaction, one company: forTenant sets the tenant the row
        // policies check, so this upsert can only ever touch the caller's
        // own rows — a company id never appears in this tool's arguments.
        const settings = await forTenant(who, async (client) => {
          for (const key of updated) {
            const value = JSON.stringify(args[key]);
            await client.query(
              `INSERT INTO company_settings (org_id, "key", "value", "updatedAt")
               VALUES ($1, $2, $3::jsonb, $4)
               ON CONFLICT (org_id, "key")
               DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = EXCLUDED."updatedAt"`,
              [who.orgId, key, value, new Date().toISOString()],
            );
          }
          // Read back inside the same transaction: the answer is what the
          // database now holds, not what the caller hoped it sent.
          const result = await client.query<{ key: string; value: unknown }>(
            `SELECT "key", "value" FROM company_settings`,
          );
          const merged: CompanySettings = { ...DEFAULT_SETTINGS };
          for (const row of result.rows) {
            if (row.key === "currency" && typeof row.value === "string") merged.currency = row.value;
            else if (row.key === "fiscalYearStart" && typeof row.value === "string")
              merged.fiscalYearStart = row.value;
            else if (row.key === "salesThreshold" && typeof row.value === "number")
              merged.salesThreshold = row.value;
          }
          return merged;
        });

        // INVALIDATION, not expiry: the writer deletes its own cache key,
        // so the next read rebuilds from the row just written. This is
        // what makes "cached settings" safe to read right after a write.
        await tenantCache.invalidate(env, who, "settings");

        return {
          content: [
            {
              type: "text",
              text: `Updated ${updated.join(", ")}. Now: currency ${settings.currency}, fiscal year starts ${settings.fiscalYearStart}, threshold ${settings.salesThreshold}.`,
            },
          ],
          structuredContent: { settings, updated },
        };
      } catch (error) {
        return toolError(
          `Could not update company settings (${error instanceof Error ? error.message : "unknown error"}). Nothing was changed — try again.`,
        );
      }
    },
  );
}
