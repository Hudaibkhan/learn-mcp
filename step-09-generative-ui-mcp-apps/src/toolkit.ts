// Shared tool plumbing: the refusal every tool starts with, and the
// recoverable error shape every tool fails with.
//
// Kept in its own module because both server.ts (the auth/member tool) and
// sales.ts (the Neon tools) need them — importing them from each other
// would make the two modules circular.

import type { TenantContext } from "./identity";

// A recoverable tool error: the model sees WHAT went wrong and WHAT TO DO
// next, instead of an exception that becomes an opaque "server error".
export function toolError(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

// ── result shaping (shared by sales.ts and orders.ts) ─────────────────────
// Keep it small: one header line, one line per row, no sample rows, no
// prose the model already knows. Values arrive as strings (numeric) or
// Date (date columns are cast to text in the SQL), so format defensively.

export function display(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

export function rowsToText(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "(no rows)";
  const columns = Object.keys(rows[0]!);
  return [
    columns.join(" | "),
    ...rows.map((row) => columns.map((column) => display(row[column])).join(" | ")),
  ].join("\n");
}

// The verified caller of this request, or the refusal to return instead.
// Every tool starts here — no principal, no work. The union return is what
// lets TypeScript NARROW `who` to a real identity below: after the check,
// no tool can accidentally fall through using an undefined caller.
export function requireCaller(
  identity: TenantContext | undefined,
): TenantContext | ReturnType<typeof toolError> {
  if (identity !== undefined) return identity;
  return toolError(
    "This call reached the tool without a verified user behind it, so it was refused. Connect the connector, sign in, and try again.",
  );
}

// The admin gate every WRITE tool starts with, once who is established:
// owner and admin hold the same right in this bootcamp's roles. Returns
// the 403 refusal instead of throwing, so the caller returns it as a tool
// error. Authentication (the token) proved who the caller is; this line
// decides whether who MAY — the role is the one read fresh from the
// membership table on this very request, so a demotion lands on the next
// call, not when the access token expires.
export function requireAdmin(
  who: TenantContext,
  tool: string,
): ReturnType<typeof toolError> | undefined {
  if (who.role === "admin" || who.role === "owner") return undefined;
  return toolError(
    `403 Forbidden: ${tool} is limited to company admins. Your role in this company is "${who.role}" — ask an admin or the owner to run it.`,
  );
}
