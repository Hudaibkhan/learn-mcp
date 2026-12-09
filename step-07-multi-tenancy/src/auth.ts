import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import type { User } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchCimdResource } from "./cimd-fetch";

// The protected resource identifier: what MCP clients put in the OAuth
// `resource` parameter and what every access token carries as its audience
// (`aud`). `requireMcpAuth` rejects a token minted for any other resource.
// It must be EXACTLY the URL clients connect to, /mcp included.
export const MCP_RESOURCE =
  "https://learn-mcp-step-07.hudaib.workers.dev/mcp";

// Company slugs are derived from the user id, kept to a URL-safe alphabet.
function personalSlug(userId: string): string {
  const cleaned = userId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `personal-${cleaned || "user"}`;
}

// The instance the personal-company hook calls. It is assigned right after
// each instance is built and the hook only runs during a later request, so
// the binding is always set by then. Typed structurally (instead of as the
// instance's own type) to keep the config free of a circular type reference.
type OrgCreator = {
  api: {
    createOrganization: (args: {
      body: { name: string; slug: string; userId: string };
    }) => Promise<unknown>;
  };
};
let current: OrgCreator | null = null;

type AuthOptions = Parameters<typeof betterAuth>[0];

// The auth options as a pure function of its two environment-specific values.
// Shared on purpose: the runtime (auth.ts) builds a real instance from the
// Worker's env, and the CLI config (better-auth.config.ts) builds one with a
// scratch database so `npx auth` can read the same plugin schema for
// migrations. One definition, no drift between what runs and what the
// migrations create.
//
// `database` must be a concrete value (Better Auth has no lazy factory),
// which is exactly why the CLI file cannot reuse the runtime instance.
//
// The return type is deliberately NOT annotated: keeping the literal type is
// what lets betterAuth() infer the plugin tuple — and that inference is what
// puts each plugin's endpoints (organization's createOrganization, for one)
// on the instance's `api` type.
export function buildAuthOptions(
  database: AuthOptions["database"],
  baseURL: string | undefined,
) {
  return {
    // D1 is Better Auth's database: users, sessions, OAuth clients, JWKS
    // keys, organizations and memberships. Business data never lives here —
    // it moves to Neon from step 5. Better Auth detects the D1 binding type
    // on its own; no adapter package is needed.
    database,

    // The issuer of every token and the base of the discovery documents.
    // Read from the environment (set per Worker: localhost for `wrangler
    // dev`, the deployed https:// URL in production) — never hard-coded, so
    // the same code works in both.
    baseURL,

    // The only sign-in method for now: email + password, served by our own
    // /sign-in page. SSO (a company's own identity provider) is the optional
    // step-4 extra.
    emailAndPassword: { enabled: true },

    // Session JWTs are signed with the SAME keys as OAuth access tokens, so
    // a browser holding a session cookie could otherwise present it as an
    // access token. Shut both exits: no /token endpoint, and no set-auth-jwt
    // header (see the JWT plugin's "OAuth Provider Mode"). OAuth clients get
    // their tokens from /oauth2/token only.
    disabledPaths: ["/token"],

    // Requests come from Cloudflare's edge, not from an origin proxy: the
    // client address used for rate limiting is in CF-Connecting-IP, not
    // X-Forwarded-For (which a client could spoof end to end).
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // "Every user belongs to a company with a role." The moment a user row
    // is created (first sign-in creates the account), give them a personal
    // company. The organization plugin makes the creator its `owner`; our
    // admin checks treat owner and admin as the same right. A failure here
    // is logged, never fatal — sign-up still succeeds, and later steps add
    // a safety net that re-checks membership per request anyway.
    databaseHooks: {
      user: {
        create: {
          after: async (user: User) => {
            try {
              await current?.api.createOrganization({
                body: {
                  name: `${user.name || user.email}'s company`,
                  slug: personalSlug(user.id),
                  userId: user.id,
                },
              });
            } catch (error) {
              console.error("personal company creation failed", error);
            }
          },
        },
      },
    },

    plugins: [
      // Provides the signing keys (Ed25519, stored encrypted in D1's jwks
      // table) used for access tokens and exposes /jwks for verification.
      // disableSettingJwtHeader: true is the second half of OAuth Provider
      // Mode above — no session JWT in a response header.
      jwt({ disableSettingJwtHeader: true }),

      // THE OAuth provider for MCP. mcp() is built on the OAuth Provider
      // plugin, so registering oauthProvider() too would run two — never
      // add both. It serves /oauth2/authorize|token|consent|userinfo and the
      // RFC 9728 protected-resource metadata under /.well-known/.
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The resource identifier: advertised in discovery and demanded in
        // every access token's audience. See MCP_RESOURCE at the top.
        resource: MCP_RESOURCE,
        // Client registration: CIMD is the preferred path (advertising
        // client_id_metadata_document_supported in discovery), and these
        // two flags keep Dynamic Client Registration as the fallback the
        // 2026-07-28 spec still allows for older clients. Claude and
        // ChatGPT both speak CIMD; DCR is for clients that don't.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Some older clients register without application_type; infer it
        // (native for custom-scheme or localhost callbacks) instead of
        // rejecting their redirect URIs.
        clientRegistrationDefaultApplicationType: "infer",

        // THE COMPANY CLAIM: every access token records which company it was
        // issued for (`org_id`). The MCP endpoint reads this back from the
        // VERIFIED token (identity.ts) — never from a tool argument — so a
        // client cannot ask for another company's data. The company is the
        // one active on the session that authorized the connection; a session
        // with no active company falls back to the user's own company (the
        // personal one created at sign-up), so every token is company-bound.
        // (Claims are contributed through an OAuth provider extension.)
        extensions: [
          {
            claims: {
              accessToken: async ({ ctx, sessionId, user }) => {
                if (sessionId) {
                  const session = await ctx.context.adapter.findOne<{
                    activeOrganizationId: string | null;
                  }>({
                    model: "session",
                    where: [{ field: "id", value: sessionId }],
                  });
                  if (session?.activeOrganizationId) {
                    return { org_id: session.activeOrganizationId };
                  }
                }
                if (!user) return {};
                // Oldest membership first; the company the user OWNS (their
                // personal one) wins if they belong to several. Grant-type
                // stable — same session, same answer — which is what the token
                // endpoint's re-derived claims at introspection require.
                const memberships = await ctx.context.adapter.findMany<{
                  organizationId: string;
                  role: string;
                }>({
                  model: "member",
                  where: [{ field: "userId", value: user.id }],
                  sortBy: { field: "createdAt", direction: "asc" },
                  limit: 10,
                });
                const company =
                  memberships.find((m) => m.role === "owner") ??
                  memberships[0];
                return company ? { org_id: company.organizationId } : {};
              },
            },
          },
        ],
      }),

      // Client ID Metadata Documents: the client_id IS an https URL to a
      // document describing the client. Better Auth fetches that URL over
      // OUR transport — the Node one cannot run on Workers (see cimd-fetch.ts
      // for the contract and what the runtime lets us enforce).
      cimd({
        fetchClientMetadataResource: fetchCimdResource,
        // MCP's 2026-07-28 profile pins CIMD draft-00 and requires
        // client_name + redirect_uris in the document.
        metadataProfile: "mcp-2026-07-28",
      }),

      // Companies, members and roles: the tenant tables. Together with the
      // database hook above this is what makes "which company is this
      // request for" answerable from data, not from tool input.
      organization(),
    ],
  };
}

// Built from this Worker's env. Kept separate from getAuth so the instance's
// TYPE is inferred from the actual options rather than annotated — see the
// note on buildAuthOptions above.
function createInstance(env: Env) {
  return betterAuth(
    buildAuthOptions(env.DB, process.env.BETTER_AUTH_URL),
  );
}

export type AuthInstance = ReturnType<typeof createInstance>;

let cachedEnv: Env | null = null;
let cachedAuth: AuthInstance | null = null;

// The instance THIS Worker uses. It is not module-global: bindings are
// request-scoped, so the instance is built from the env of the first request
// that needs it and reused only while that same env object is still current.
export function getAuth(env: Env): AuthInstance {
  if (cachedAuth !== null && cachedEnv === env) return cachedAuth;
  const auth = createInstance(env);
  current = auth;
  cachedEnv = env;
  cachedAuth = auth;
  return auth;
}
