// Read by Better Auth's CLI (`npx auth generate` / `npx auth migrate`) so it
// knows the exact schema the configured plugins need — the SAME options the
// Worker runs with, built by buildAuthOptions().
//
// The database here is an in-memory SQLite, not D1: a Node process cannot
// reach a Cloudflare D1 database (D1 is only queryable through a Worker), so
// the CLI introspects this scratch copy, `generate` writes the schema SQL,
// and `wrangler d1 migrations apply` runs that SQL against the real D1.
//
// The Worker never imports this file. It exists so the CLI and the runtime
// can never drift apart on which tables exist.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./src/auth";

export const auth = betterAuth(
  // A local base URL only: the CLI has no incoming request to derive one
  // from, and the OAuth provider refuses to start without it. It affects
  // nothing the migrations generate.
  buildAuthOptions(new DatabaseSync(":memory:"), "http://localhost:8787"),
);
