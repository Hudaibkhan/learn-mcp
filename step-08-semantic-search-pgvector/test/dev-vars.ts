// The npm scripts load .dev.vars with --env-file-if-exists; the vitest
// configs and the tests they start cannot (no --env-file on vitest), so
// this helper parses the same file on the Node side and fills in whatever
// the real environment does not already provide. Real env vars win — a
// CI-set TEST_DATABASE_URL must not be overwritten by a stale file.
import { readFileSync } from "node:fs";
import path from "node:path";

const DEV_VARS_PATH = path.join(import.meta.dirname, "..", ".dev.vars");

function parseDevVars(): Record<string, string> {
  const out: Record<string, string> = {};
  let raw: string;
  try {
    raw = readFileSync(DEV_VARS_PATH, "utf8");
  } catch {
    return out; // no .dev.vars: the tests will fail with their own message
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (match) out[match[1]!] = match[2]!.trim();
  }
  return out;
}

const parsed = parseDevVars();
for (const [key, value] of Object.entries(parsed)) {
  if (process.env[key] === undefined) process.env[key] = value;
}
export const devVars = parsed;
