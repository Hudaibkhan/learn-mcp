// A CIMD (Client ID Metadata Document) transport for the Cloudflare Workers
// runtime.
//
// Better Auth's cimd() plugin fetches `client_id` URLs (and discovery-owned
// resources such as `jwks_uri`) through this function. Its contract is strict
// on purpose: resolve the hostname exactly once, reject RFC 6890 special-use
// addresses, pin the approved address for the connection, and never follow a
// redirect. Those guarantees live at the runtime's NETWORK BOUNDARY — Better
// Auth's Node implementation does its own DNS resolution and connection
// pinning, and the docs say they cannot be bolted onto the Fetch API after
// DNS resolution.
//
// workerd exposes no DNS API, so this transport does the parts the runtime
// lets us do — URL validation, hostname classification before the request,
// manual redirects, and a bounded response body — and leaves the destination
// itself to Cloudflare's egress filtering. That split is documented here
// rather than faked: test/cimd-fetch.test.ts drives every rule below through
// an injected fetch.

export type ClientMetadataResourceFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Response | Promise<Response>;

// A Client ID Metadata Document is a few KB of JSON. Anything this large is
// not a metadata document; refusing the body keeps one hostile URL from
// filling the isolate's memory.
const MAX_BODY_BYTES = 256 * 1024;

// One metadata fetch must finish quickly: the user is waiting on a sign-in
// redirect, and a hung fetch stalls the whole authorization flow.
const FETCH_TIMEOUT_MS = 10_000;

// ── Address classification (RFC 6890 + names that only resolve privately) ─

function isBlockedIPv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map(Number);
  // Not a parseable address at all → do not send the request and let the
  // runtime guess where "999.1.1.1" goes.
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return true;
  const [a, b, c] = octets;
  return (
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 || // RFC 1918 private
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local, incl. cloud metadata services
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918 private
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 documentation
    (a === 192 && b === 168) || // RFC 1918 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 198 && b === 51 && c === 100) || // documentation
    (a === 203 && b === 0 && c === 113) || // documentation
    a >= 224 // multicast (224/4), reserved (240/4), broadcast
  );
}

function isBlockedIPv6(rawHost: string): boolean {
  if (!rawHost.startsWith("[") || !rawHost.endsWith("]")) return false;
  const inner = rawHost.slice(1, -1).toLowerCase();
  // IPv4-mapped addresses (::ffff:10.0.0.1) smuggle an IPv4 address through
  // the IPv6 syntax, so classify the inner address by the IPv4 rules.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(inner);
  if (mapped) return isBlockedIPv4(mapped[1]!);
  return (
    inner === "::" || // unspecified
    inner === "::1" || // loopback
    /^f[cd]/.test(inner) || // fc00::/7 unique local
    /^fe[89ab]/.test(inner) || // fe80::/10 link-local
    inner.startsWith("ff") || // multicast
    inner.startsWith("::") // IPv4-compatible leftovers in ::0.0.0.0 form
  );
}

function isBlockedHostname(rawHost: string): boolean {
  if (rawHost.startsWith("[")) return isBlockedIPv6(rawHost);
  // A trailing dot is the same host ("localhost." is localhost).
  const host = rawHost.toLowerCase().replace(/\.$/, "");
  if (host === "") return true;
  // Single-label names resolve inside a private network (this also catches
  // "localhost"), and so do the reserved local suffixes below.
  if (!host.includes(".")) return true;
  if (
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  return isBlockedIPv4(host);
}

// ── The transport ──────────────────────────────────────────────────────────

function validateUrl(url: URL): void {
  if (url.protocol !== "https:") {
    // A CIMD document URL must be HTTPS (the draft says so outright), which
    // also rules out cleartext interception of the client's identity.
    throw new Error(`CIMD metadata URL must be https, got ${url.protocol}`);
  }
  if (url.username !== "" || url.password !== "") {
    // userinfo@host tricks both human review and some parsers; a legitimate
    // metadata document never carries credentials in its URL.
    throw new Error("CIMD metadata URL must not contain credentials");
  }
  if (isBlockedHostname(url.hostname)) {
    throw new Error(`CIMD metadata host is not public-routable: ${url.hostname}`);
  }
}

// Read a 2xx body while counting bytes, so one oversized document is refused
// instead of buffered. Returns the original response untouched when there is
// no body (204) — only successful responses are clamped; every other status
// is handed back exactly as the server sent it.
async function clampBody(
  response: Response,
): Promise<Response> {
  if (response.body === null) return response;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error(
        `CIMD metadata document exceeds ${MAX_BODY_BYTES} bytes`,
      );
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(merged, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// Built with an injectable fetch so tests can drive every rule (redirect
// refusal, 304 pass-through, size caps) without a network.
export function createCimdFetcher(
  fetchImpl: typeof fetch = fetch,
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const url =
      input instanceof URL
        ? input
        : new URL(typeof input === "string" ? input : input.url);
    validateUrl(url);

    const headers = new Headers(init?.headers);
    headers.set("accept", "application/json, application/jwk-set+json");

    const response = await fetchImpl(url, {
      ...init,
      headers,
      // "manual" means the runtime hands back the 3xx instead of following
      // it: a redirect target is chosen by the remote party, which is exactly
      // the second hop the contract forbids. The response is RETURNED, never
      // followed — see the status handling below.
      redirect: "manual",
      // Callers may pass their own signal (the plugin aborts on timeout);
      // only supply one when they did not.
      signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    // 304 Not Modified: the plugin revalidates a cached document with
    // If-None-Match, so a 304 is a SUCCESS for it — pass the empty response
    // through untouched (there is no body to clamp or inspect).
    if (response.status === 304) return response;
    // Every 3xx is refused by being returned un-followed; 4xx/5xx go back
    // unchanged too so the plugin can classify them (transient vs terminal).
    if (response.status < 200 || response.status >= 300) return response;

    return clampBody(response);
  };
}

export const fetchCimdResource = createCimdFetcher();
