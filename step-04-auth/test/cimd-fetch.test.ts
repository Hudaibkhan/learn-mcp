import { describe, expect, it } from "vitest";
import { createCimdFetcher } from "../src/cimd-fetch";

// Every rule of the CIMD transport, driven through an injected fetch — no
// network, no flakiness. Two properties matter most for security:
//   1. a 3xx is RETURNED, never followed (the redirect target is chosen by
//      the remote party, so following it would be a second, unreviewed hop),
//   2. a 304 passes through, because Better Auth's CIMD plugin revalidates a
//      cached document with If-None-Match and treats 304 as success.

// A fetch that records how it was called, so a test can prove not just what
// came back but that NO second request was ever made.
function fakeFetch(
  handler: (url: string, init: RequestInit) => Response,
): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      input instanceof URL
        ? input.toString()
        : typeof input === "string"
          ? input
          : input.url;
    const record = init ?? {};
    calls.push({ url, init: record });
    return handler(url, record);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const DOC_URL = "https://chatgpt.com/oauth/client.json";

describe("CIMD fetch: redirect refusal", () => {
  // The prompt's requirement, one test per status: every redirect a server
  // could use to bounce us somewhere else is refused — returned un-followed,
  // with exactly one request ever made and redirect:"manual" so even the
  // runtime cannot follow it behind our back.
  it.each([301, 302, 303, 307, 308])(
    "refuses a %i redirect instead of following it",
    async (status) => {
      const { fetchImpl, calls } = fakeFetch(
        () =>
          new Response(null, {
            status,
            headers: { location: "https://attacker.example/steal" },
          }),
      );
      const fetcher = createCimdFetcher(fetchImpl);

      const res = await fetcher(DOC_URL);

      // The 3xx itself comes back so the plugin sees a failed fetch, not a
      // document — and the Location was never requested.
      expect(res.status).toBe(status);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(DOC_URL);
      expect(calls[0]!.init.redirect).toBe("manual");
    },
  );

  // 304 is the opposite: the plugin revalidates its cache with If-None-Match
  // and treats 304 as "your cached copy is still good", so it must arrive
  // untouched — headers included, because the ETag is what it compared.
  it("lets 304 Not Modified through with its validators intact", async () => {
    const etag = '"doc-v1"';
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(null, { status: 304, headers: { etag } }),
    );
    const fetcher = createCimdFetcher(fetchImpl);

    const res = await fetcher(DOC_URL, {
      headers: { "if-none-match": etag },
    });

    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(etag);
    // The caller's revalidation header actually reached the server.
    expect(new Headers(calls[0]!.init.headers).get("if-none-match")).toBe(etag);
    expect(calls).toHaveLength(1);
  });
});

describe("CIMD fetch: normal and error responses", () => {
  it("returns a 200 document with its body, our Accept header and a timeout", async () => {
    const document = JSON.stringify({
      client_id: DOC_URL,
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    });
    const { fetchImpl, calls } = fakeFetch(
      () =>
        new Response(document, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const fetcher = createCimdFetcher(fetchImpl);

    const res = await fetcher(DOC_URL);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      client_id: DOC_URL,
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("accept")).toBe(
      "application/json, application/jwk-set+json",
    );
    // No caller signal was passed, so the fetch got its own bounded one.
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  // 4xx/5xx go back exactly as received: the plugin decides for itself
  // whether an error is transient (retry later) or terminal (this client_id
  // is not fetchable), and it cannot classify a response we rewrote.
  it.each([404, 429, 500, 503])(
    "hands a %i back unchanged for the plugin to classify",
    async (status) => {
      const { fetchImpl, calls } = fakeFetch(
        () => new Response("upstream says no", { status }),
      );
      const fetcher = createCimdFetcher(fetchImpl);

      const res = await fetcher(DOC_URL);

      expect(res.status).toBe(status);
      expect(await res.text()).toBe("upstream says no");
      expect(calls).toHaveLength(1);
    },
  );

  it("returns a bodiless 204 unchanged", async () => {
    const { fetchImpl } = fakeFetch(() => new Response(null, { status: 204 }));
    const fetcher = createCimdFetcher(fetchImpl);

    const res = await fetcher(DOC_URL);

    expect(res.status).toBe(204);
  });

  it("refuses a document larger than 256 KiB instead of buffering it", async () => {
    const oversized = new Uint8Array(256 * 1024 + 1);
    const { fetchImpl } = fakeFetch(
      () => new Response(oversized, { status: 200 }),
    );
    const fetcher = createCimdFetcher(fetchImpl);

    await expect(fetcher(DOC_URL)).rejects.toThrow(/exceeds 262144 bytes/);
  });

  it("keeps the caller's headers and signal, overriding only Accept", async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = fakeFetch(
      () => new Response("{}", { status: 200 }),
    );
    const fetcher = createCimdFetcher(fetchImpl);

    await fetcher(DOC_URL, {
      headers: { "if-none-match": '"old"' },
      signal: controller.signal,
    });

    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("if-none-match")).toBe('"old"');
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });
});

describe("CIMD fetch: URLs that must never be requested", () => {
  // Validation happens BEFORE any request: these URLs are refused with an
  // error and the injected fetch never sees them (calls stays empty).
  it.each([
    ["plain http", "http://example.com/doc.json"],
    ["credentials in the URL", "https://user:pass@example.com/doc.json"],
    ["IPv4 loopback", "https://127.0.0.1/doc.json"],
    ["cloud metadata address", "https://169.254.169.254/latest/meta-data/"],
    ["single-label (private) name", "https://intranet/doc.json"],
    ["mDNS .local name", "https://nas.local/doc.json"],
    ["IPv6 loopback", "https://[::1]/doc.json"],
    ["IPv4-mapped IPv6 private", "https://[::ffff:10.0.0.1]/doc.json"],
  ])("refuses a %s before sending anything", async (_label, url) => {
    const { fetchImpl, calls } = fakeFetch(
      () => new Response("{}", { status: 200 }),
    );
    const fetcher = createCimdFetcher(fetchImpl);

    await expect(fetcher(url)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
