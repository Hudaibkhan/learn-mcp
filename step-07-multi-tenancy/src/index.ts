import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, MCP_RESOURCE } from "./auth";
import { IdentityError, resolveTenant } from "./identity";
import { mcpHandler } from "./mcp";
import { acceptInvitationPage, acceptInvitationRequest } from "./members";
import { consentPage, homePage, signInPage } from "./pages";

// Paths Better Auth owns: its sign-in/session APIs under /api/auth, the
// OAuth 2.1 endpoints mcp() serves (discovery, authorize, token, consent,
// jwks — all mounted under /api/auth), and discovery documents under
// /.well-known (RFC 8414 / RFC 9728) — a client that gets a 401 on /mcp
// fetches exactly these to find out how to get a token.
function isAuthPath(pathname: string): boolean {
  return (
    pathname === "/jwks" ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/oauth2/") ||
    pathname.startsWith("/.well-known/")
  );
}

// A request whose company/role check failed: an MCP-shaped body, so a client
// that only understands JSON-RPC still shows the reason — 401 for a token
// that cannot name its subject, 403 for a company problem (no company in the
// token, or the membership is gone).
function identityRejected(error: IdentityError): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: error.message },
    },
    {
      status: error.status,
      headers: { "access-control-allow-origin": "*" },
    },
  );
}

// Export an object with fetch() — never export the handler callable itself,
// because Wrangler would treat a function default export as a WorkerEntrypoint.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Everything Better Auth serves: sign-in, sessions, OAuth endpoints,
    // discovery. Better Auth sees these; the MCP handler never does.
    if (isAuthPath(pathname)) {
      return getAuth(env).handler(request);
    }

    // The two pages the OAuth flow redirects a browser to (mcp() names them
    // in loginPage/consentPage), plus a home page for a stray visit. GET
    // only: the sign-in and consent ACTIONS are Better Auth endpoints above.
    if (request.method === "GET") {
      if (pathname === "/sign-in") return signInPage();
      if (pathname === "/consent") return consentPage();
      if (pathname === "/") return homePage();
      // The invitation an invitee opens: GET shows the page, POST accepts
      // it (session cookie checked, invited email matched — members.ts).
      if (pathname === "/accept-invitation") return acceptInvitationPage();
    }
    if (request.method === "POST" && pathname === "/accept-invitation") {
      return acceptInvitationRequest(request, env);
    }

    // /mcp is the protected resource: no valid access token, no MCP.
    if (pathname === "/mcp") {
      // A CORS preflight carries no token by design — answer it before the
      // auth check, exactly as the handler would have done on its own.
      if (request.method === "OPTIONS") {
        return mcpHandler(request, env, ctx);
      }

      // requireMcpAuth verifies the bearer token (signature against our JWKS
      // in-process, issuer, audience = MCP_RESOURCE, expiry, azp) and, when
      // there is no token, answers 401 with the RFC 9728 WWW-Authenticate
      // challenge that points the client at our discovery document.
      const guard = requireMcpAuth(
        getAuth(env),
        async (verified, claims) => {
          // Signature is checked — now the TENANCY facts for this request:
          // the company from the token's claim, the role and tier looked up
          // fresh in the database (removals, demotions and tier changes
          // apply on the next call).
          let identity;
          try {
            identity = await resolveTenant(env, claims);
          } catch (error) {
            if (error instanceof IdentityError) return identityRejected(error);
            throw error;
          }

          // Hand the verified facts to the MCP handler: AuthInfo is the SDK's
          // pass-through channel — the handler never derives any of it from
          // request headers itself. The factory in mcp.ts reads identity from
          // here and bakes it into the server built for this request.
          const token =
            verified.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
            "";
          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(" ").filter(Boolean)
              : [];
          const clientId =
            typeof claims.azp === "string"
              ? claims.azp
              : typeof claims.client_id === "string"
                ? claims.client_id
                : "";

          return mcpHandler.fetch(verified, {
            authInfo: {
              token,
              clientId,
              scopes,
              ...(typeof claims.exp === "number"
                ? { expiresAt: claims.exp }
                : {}),
              extra: { identity },
            },
          });
        },
        // The resource identifier the token must be audience-bound to.
        { resource: MCP_RESOURCE },
      );
      const response = await guard(request);
      // The 401 carries only the public RFC 9728 challenge (where to find
      // discovery). Server-side connectors read it without CORS, but a browser
      // client needs ACAO to read the header at all — the MCP handler already
      // gives 200s `*`, so this only puts the challenge on equal footing.
      if (response.status === 401 && !response.headers.has("access-control-allow-origin")) {
        const headers = new Headers(response.headers);
        headers.set("access-control-allow-origin", "*");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    }

    // Any other path: the MCP handler answers (its own route check gives the
    // 404) with no token check — only /mcp is a protected resource.
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
