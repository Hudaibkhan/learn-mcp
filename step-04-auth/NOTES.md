# Step 04: Auth — NOTES

**Live server:** https://learn-mcp-step-04.hudaib.workers.dev/mcp

## Defence video

https://drive.google.com/file/d/168nST7WhuZqv3khFnU_HBspqfQuY51RS/view?usp=sharing

## What I built, the choices I made, and how to run it

This step added real authentication to my step-03 MCP server. Signing in is handled by **Better Auth** running inside the same Worker: users register with email and password, and auth data (users, organizations, memberships) lives in **Cloudflare D1**, while the notes themselves stay in **Workers KV**. Every sign-up automatically creates a personal company for the user through a `databaseHooks.user.create.after` hook, so a membership row with the `owner` role exists from the very first second.

When Claude or ChatGPT connects to the server, the connector goes through an OAuth flow on our own authorization server: discover → register the client → sign in → consent page → authorization code → access token. My main design choice here was **CIMD (ChatGPT's client metadata document) as primary discovery, with Dynamic Client Registration as a fallback**, so both clients work through one path. The token records the company it was issued for (`org_id` claim), and the MCP endpoint reads the company and user **only from the verified token** — never from tool input — while the role is re-checked against the membership table on every request. The consent page is a small custom page in `src/pages.ts`; while testing I hit a 404 because it posted to `/oauth2/consent` instead of Better Auth's real mount path `/api/auth/oauth2/consent`, which I fixed and verified on the deployed server.

Notes stay isolated by construction: every KV key is prefixed `org:<orgId>:user:<userId>:note:`, so one user's notes are simply not in another user's key space. The four note tools run as the signed-in identity, and `list_company_members` is an admin-only tool that demonstrates role-based access (a member gets a 403 error).

**How to run it:** `npm install`, then `npm run dev` and open the MCP Inspector against `http://localhost:8787/mcp` (local sign-in uses the `.dev.vars` values copied from `.dev.vars.example`). `npm test` runs the Vitest suite in the Workers runtime, `npm run typecheck` type-checks, and `npm run deploy` publishes it — the live server for this step is `https://learn-mcp-step-04.hudaib.workers.dev/mcp`.

## Reflection

- **What I learned:** How one MCP server can serve many people's data at the same time while keeping each person's notes separate — one user's data never reaches another user, because the company and the user come from the verified token and are baked into the KV key (`org:<orgId>:user:<userId>:note:`), never from anything the client sends.
- **What was hard and how I got past it:** The consent page's Approve button gave a 404: the page posted to `/oauth2/consent`, while every Better Auth endpoint lives under `/api/auth/...`. I compared both paths, fixed the two URLs in `src/pages.ts` (the consent POST and the sign-in resume URL), deployed, and verified it — the old path still returns 404, the new one answers.
- **What I will learn next on my own:** The Better Auth organization plugin's invite/accept flow in detail.
