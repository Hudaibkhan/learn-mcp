// The two browser pages Better Auth's OAuth flow sends a person to, plus a
// tiny home page. They are plain HTML served by this Worker — no framework,
// no build step, and nothing interpolated from the query string into the
// markup (the pages read their own query with URLSearchParams and set
// textContent, so a crafted client_id can never inject script here).

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  // These pages carry the OAuth hand-off, so lock them down a little.
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

// Shared by every page this Worker serves, including the invitation page
// in members.ts — exported so a new page does not grow a second copy of
// the same sixteen lines.
export const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; display: grid;
         place-items: center; min-height: 100vh; }
  main { width: min(22rem, calc(100vw - 3rem)); }
  h1 { font-size: 1.3rem; margin: 0 0 .25rem; }
  .sub { margin: 0 0 1.25rem; opacity: .75; font-size: .95rem; }
  label { display: block; margin-bottom: .75rem; font-size: .9rem; }
  input { width: 100%; box-sizing: border-box; margin-top: .25rem; padding: .5rem .6rem;
          border: 1px solid rgba(128,128,128,.45); border-radius: .5rem;
          background: transparent; font: inherit; }
  button { font: inherit; padding: .55rem .75rem; border-radius: .5rem; cursor: pointer;
           border: 1px solid rgba(128,128,128,.45); background: transparent; }
  button.primary { background: #1466d8; border-color: #1466d8; color: #fff; }
  .actions { display: flex; gap: .5rem; margin-top: 1rem; }
  #err { color: #c62828; min-height: 1.4em; font-size: .9rem; }
  ul { padding-left: 1.1rem; }
  code { word-break: break-all; }
`;

// /sign-in — email + password. The page posts to Better Auth's API with the
// signed OAuth query it was redirected with (`oauth_query`): that signature is
// what lets the auth server continue the SAME authorization request after the
// sign-in instead of starting over.
export function signInPage(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Stockroom</title>
<style>${STYLE}</style>
<main>
  <h1>Stockroom</h1>
  <p class="sub">Sign in to let the connector you just added use your sales assistant.</p>
  <form id="f">
    <label>Name <input id="name" autocomplete="name" placeholder="Ayesha Khan"></label>
    <label>Email <input id="email" type="email" autocomplete="username" required></label>
    <label>Password <input id="password" type="password" minlength="8"
        autocomplete="current-password" required></label>
    <div class="actions">
      <button class="primary" type="submit">Sign in</button>
      <button id="signUp" type="button">Create account</button>
    </div>
  </form>
  <p id="err" role="alert"></p>
</main>
<script>
  // The signed query the auth server appended when it redirected here.
  var q = location.search.slice(1);
  var err = document.getElementById("err");

  async function send(path, body) {
    err.textContent = "";
    // oauth_query carries this page's signed OAuth parameters, so the auth
    // server knows which authorization request to continue after we sign in.
    var payload = Object.assign({}, body, q ? { oauth_query: q } : {});
    var res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    var data = await res.json().catch(function () { return null; });
    if (!res.ok) {
      err.textContent = (data && (data.message || data.code)) ||
        ("That did not work (" + res.status + "). Try again.");
      return;
    }
    // Success: the server may already answer with the next step of the OAuth
    // flow (a consent page, or the redirect back to the app). If it did not
    // — a plain sign-in outside the flow — resume the authorization request
    // ourselves, or just land on the home page when nobody was mid-flow.
    location.href = (data && typeof data.url === "string") ? data.url
      : (q ? "/api/auth/oauth2/authorize?" + q : "/");
  }

  document.getElementById("f").addEventListener("submit", function (event) {
    event.preventDefault();
    send("/api/auth/sign-in/email", {
      email: document.getElementById("email").value.trim(),
      password: document.getElementById("password").value,
    });
  });
  document.getElementById("signUp").addEventListener("click", function () {
    send("/api/auth/sign-up/email", {
      name: document.getElementById("name").value.trim() || "Stockroom user",
      email: document.getElementById("email").value.trim(),
      password: document.getElementById("password").value,
    });
  });
</script>
</html>`,
    { headers: HTML_HEADERS },
  );
}

// /consent — "this app wants these permissions". Approving (or denying) posts
// to the auth server's consent endpoint with the same signed query, and the
// answer tells the page where to go next (usually the app's own redirect_uri
// with an authorization code in it).
export function consentPage(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve access · Stockroom</title>
<style>${STYLE}</style>
<main>
  <h1>Approve this connection?</h1>
  <p class="sub"><strong id="client"></strong> wants to use your Stockroom account.</p>
  <p>It will be able to:</p>
  <ul id="scopes"></ul>
  <p>Resource: <code id="resource"></code></p>
  <p>Back to: <code id="redirect"></code></p>
  <div class="actions">
    <button class="primary" id="approve" type="button">Approve</button>
    <button id="deny" type="button">Deny</button>
  </div>
  <p id="err" role="alert"></p>
</main>
<script>
  var q = location.search.slice(1);
  var params = new URLSearchParams(location.search);

  // Human wording per scope; anything unknown is shown verbatim.
  var words = {
    openid: "Confirm who you are",
    profile: "Read your name and profile",
    email: "Read your email address",
    offline_access: "Keep access until you disconnect the connector",
  };
  document.getElementById("client").textContent =
    params.get("client_id") || "An unnamed app";
  document.getElementById("resource").textContent =
    params.get("resource") || "(not specified)";
  document.getElementById("redirect").textContent =
    params.get("redirect_uri") || "(not specified)";
  var list = document.getElementById("scopes");
  (params.get("scope") || "").split(" ").filter(Boolean).forEach(function (scope) {
    var item = document.createElement("li");
    item.textContent = words[scope] ? words[scope] + " (" + scope + ")" : scope;
    list.appendChild(item);
  });
  if (!list.children.length) {
    var item = document.createElement("li");
    item.textContent = "No specific permissions were requested";
    list.appendChild(item);
  }

  async function decide(accept) {
    document.getElementById("err").textContent = "";
    // Better Auth mounts its endpoints under /api/auth — the same base the
    // discovery document advertises for token_endpoint and friends.
    var res = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accept: accept, oauth_query: q }),
    });
    var data = await res.json().catch(function () { return null; });
    if (!res.ok || !data || typeof data.url !== "string") {
      document.getElementById("err").textContent =
        "Could not record your choice (" + (data && data.message || res.status) + ").";
      return;
    }
    // Wherever the server says: the app's redirect_uri with the code, or an
    // error URL when the person denied.
    location.href = data.url;
  }
  document.getElementById("approve").addEventListener("click", function () { decide(true); });
  document.getElementById("deny").addEventListener("click", function () { decide(false); });
</script>
</html>`,
    { headers: HTML_HEADERS },
  );
}

// A one-screen home page: connectors only ever talk to /mcp, but a person who
// opens the URL directly should not be met by a 404.
export function homePage(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stockroom sales assistant</title>
<style>${STYLE}</style>
<main>
  <h1>Stockroom sales assistant</h1>
  <p class="sub">This is the auth server behind the MCP connector. Connect it
    from Claude or ChatGPT and you will be sent to the sign-in page; or manage
    your own account here.</p>
  <p><a href="/sign-in">Sign in or create an account</a></p>
</main>
</html>`,
    { headers: HTML_HEADERS },
  );
}
