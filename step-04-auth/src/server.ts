import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
// The Worker's bindings (KV, and later D1/Hyperdrive) are NOT handed to the
// factory — Cloudflare's official pattern is to import them from
// "cloudflare:workers", which always resolves to the current request's env.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listCompanyMembers, type RequestIdentity } from "./identity";

// ── Where the notes live ──────────────────────────────────────────────────
// Cloudflare may run many copies of this Worker at once. A note kept in the
// Worker's memory would only exist for whichever copy happened to answer the
// "create" call — the next "list" call may land on a different copy and see
// nothing. So every tool reads and writes the SAME KV namespace through the
// NOTES binding (wrangler.jsonc), which every copy can reach.
//
// Signing in (step 4) gives every request a verified identity — see
// RequestIdentity in identity.ts. The notes themselves are still ONE shared
// keyspace at this point: prefixing every key with the company and user
// arrives with the per-user scoping work right after this.

// Key layout — every note lives under ITS OWNER's namespace:
//
//   org:<orgId>:user:<userId>:note:<noteId>
//
// The company and the user come from the VERIFIED token (RequestIdentity),
// never from a tool argument, so listing with this prefix returns exactly
// this caller's notes. Another user's notes are not hidden by filtering —
// their keys simply live somewhere else. The "note:" segment names the kind
// of entry, so more kinds can share one user's namespace later.
function notePrefix(identity: RequestIdentity): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

// Ids are time-sortable: base36 milliseconds, padded to a fixed width, plus
// 8 random hex characters. KV list returns keys in lexicographic order, so
// fixed-width timestamps give us "newest first" without reading any values.
// e.g. "2gyn9k1x_4f9a2b71" — the id a client sees, WITHOUT the key prefix.
const ID_PATTERN = /^[0-9a-z]{9}_[0-9a-f]{8}$/;
const idSchema = z
  .string()
  .regex(ID_PATTERN)
  .describe(
    'A note id as returned by create_note or list_notes, e.g. "2gyn9k1x_4f9a2b71".',
  );

const CATEGORIES = ["call", "email", "meeting", "other"] as const;
const categorySchema = z.enum(CATEGORIES);

// What a note resource says it is. "text/plain" on purpose: a host that trusts
// a mimeType could render HTML, and a note's text may come from a customer.
const NOTE_MIME_TYPE = "text/plain";

// The value stored in KV (the full note) …
type NoteRecord = {
  id: string;
  text: string;
  category: (typeof CATEGORIES)[number];
  createdAt: string;
};

// … and the metadata stored beside it, so list_notes can return previews
// WITHOUT fetching a single full value (KV list returns metadata inline).
// That keeps list responses small: model context is the scarce resource.
type NoteMetadata = {
  preview: string;
  category: (typeof CATEGORIES)[number];
  createdAt: string;
};

// A recoverable tool error: the model sees WHAT went wrong and WHAT TO DO
// next, instead of an exception that becomes an opaque "server error".
function toolError(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

// The verified caller of this request, or the refusal to return instead.
// Every tool starts here — no principal, no work. The union return is what
// lets TypeScript NARROW `who` to a real identity below: after the check,
// no tool can accidentally fall through using an undefined caller.
function requireCaller(
  identity: RequestIdentity | undefined,
): RequestIdentity | ReturnType<typeof toolError> {
  if (identity !== undefined) return identity;
  return toolError(
    "This call reached the tool without a verified user behind it, so it was refused. Connect the connector, sign in, and try again.",
  );
}

function makePreview(text: string): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

// The server FACTORY: called once per request, so nothing here survives the
// request. Tools close over the KV binding (via "cloudflare:workers") and
// over THIS request's verified caller — never over request data.
//
// `notify` comes from the handler (see mcp.ts). It is how a tool says "the
// resource list changed"; without it — in a test that builds a bare server —
// the optional call is simply skipped.
//
// `identity` is who the access token says is calling (user, company, role),
// resolved by the auth guard before the request reaches this factory.
export function createMcpServer(
  notify?: ServerNotifier,
  identity?: RequestIdentity,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  // ── list_notes (READ) ──────────────────────────────────────────────────
  // Returns one page of short previews + ids, never full text: a model's
  // context fills up fast, and get_note exists for reading one note.
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the account's notes, newest first, as short previews with their ids — one page at a time (up to 50 per page). Use this when the user asks what notes exist or wants their recent notes. Returns previews only: use get_note to read one note's full text.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum notes to return in one page. Hard cap: 50."),
        cursor: z
          .string()
          .max(1024)
          .optional()
          .describe(
            "The nextCursor value from a previous list_notes response. Omit it for the first page.",
          ),
      }),
      outputSchema: z.object({
        notes: z
          .array(
            z.object({
              id: idSchema,
              preview: z.string().describe("First characters of the note."),
              category: categorySchema.describe("What the note is about."),
              createdAt: z
                .string()
                .describe("ISO 8601 UTC timestamp of when it was created."),
            }),
          )
          .describe("One entry per note, newest first."),
        nextCursor: z
          .string()
          .optional()
          .describe(
            "Pass back as cursor for the next page. Absent when there are no more notes.",
          ),
        count: z.number().int().describe("Notes in this page."),
      }),
      // Reads change nothing: hosts may auto-approve it, and it is safe to
      // retry (annotations are hints to the host, not rules for the model).
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        // The prefix IS the isolation: it is built from the verified caller,
        // so KV only ever sees keys inside this user's own namespace.
        const prefix = notePrefix(who);
        const page = await env.NOTES.list({
          prefix,
          limit,
          cursor,
        });

        const notes = page.keys.map((key) => {
          // list() returns metadata written alongside each value — no reads.
          const meta = key.metadata as NoteMetadata | undefined;
          return {
            // The key is org:...:note:<id>; clients only ever see the id.
            id: key.name.slice(prefix.length),
            preview: meta?.preview ?? "",
            category: meta?.category ?? "other",
            createdAt: meta?.createdAt ?? "",
          };
        });

        const nextCursor = page.list_complete ? undefined : page.cursor;
        const summary =
          notes.length === 0
            ? "No notes yet. Use create_note to add the first one."
            : `${notes.length} note(s), newest first:\n${notes
                .map((n) => `- ${n.id}: ${n.preview}`)
                .join("\n")}${
                nextCursor ? "\nMore notes remain: call list_notes again with this cursor." : ""
              }`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { notes, nextCursor, count: notes.length },
        };
      } catch (error) {
        return toolError(
          `Could not list notes (${error instanceof Error ? error.message : "unknown error"}). The notes store may be briefly unavailable — try again.`,
        );
      }
    },
  );

  // ── get_note (READ) ────────────────────────────────────────────────────
  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Read one note's full text by its id, with its category and creation time. Use this when the user asks what a specific note says. If you only know roughly which note, call list_notes first to find the id — this tool never lists notes.",
      inputSchema: z.object({ id: idSchema }),
      outputSchema: z.object({
        id: idSchema,
        text: z.string().describe("The full note text."),
        category: categorySchema.describe("What the note is about."),
        createdAt: z.string().describe("ISO 8601 UTC timestamp."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        // A key built from the CALLER's prefix: the same id under another
        // user's namespace simply does not exist here, so guessing an id
        // across tenants returns "not found", never someone else's note.
        const value = await env.NOTES.get(notePrefix(who) + id);
        if (value === null) {
          // A dead end would make the model tell the user "it's broken";
          // this points at the next step instead (book lesson 17.3).
          return toolError(
            `No note with id "${id}". Call list_notes to see the available ids, then retry with one of those.`,
          );
        }
        const note = JSON.parse(value) as NoteRecord;
        return {
          content: [
            {
              type: "text",
              text: `[${note.category}, ${note.createdAt}] ${note.text}`,
            },
          ],
          structuredContent: note,
        };
      } catch (error) {
        return toolError(
          `Could not read note ${id} (${error instanceof Error ? error.message : "unknown error"}). Try again.`,
        );
      }
    },
  );

  // ── create_note (WRITE) ────────────────────────────────────────────────
  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Save a new note, such as what a Stockroom customer said on a call (\"called Ali at Karachi Foods, wants a price list on Friday\"). Use this when the user wants to record or remember something. Returns the new note's id — keep it for later get_note or delete_note calls.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(2000)
          .describe(
            "The note's content, 1–2000 characters. One short paragraph, in the user's own words.",
          ),
        category: categorySchema
          .default("other")
          .describe(
            "What the note is about. Defaults to \"other\" when the user does not say.",
          ),
      }),
      outputSchema: z.object({
        id: idSchema,
        text: z.string().describe("The note as stored."),
        category: categorySchema.describe("The category used."),
        createdAt: z.string().describe("ISO 8601 UTC timestamp."),
      }),
      // Not read-only (it writes), not destructive (it changes nothing that
      // existed), and NOT idempotent: a retried call would store a second
      // copy of the note.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ text, category }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        // Zod's min(1) still allows whitespace-only strings — check for real
        // content and fail with something the model can correct.
        if (text.trim().length === 0) {
          return toolError(
            "The note's text is empty. Send the actual note content, e.g. \"called Ali at Karachi Foods, wants a price list on Friday\".",
          );
        }

        const id = `${Date.now().toString(36).padStart(9, "0")}_${crypto
          .randomUUID()
          .replaceAll("-", "")
          .slice(0, 8)}`;
        const note: NoteRecord = {
          id,
          text: text.trim(),
          category,
          createdAt: new Date().toISOString(),
        };
        const preview = makePreview(note.text);

        // The value is the full note; the metadata rides along so list_notes
        // can show previews without reading this value back. The KEY carries
        // the owner, so the note is born inside the caller's namespace.
        await env.NOTES.put(notePrefix(who) + id, JSON.stringify(note), {
          metadata: {
            preview,
            category: note.category,
            createdAt: note.createdAt,
          } satisfies NoteMetadata,
        });

        // The resource list just gained an entry: tell any client holding a
        // subscriptions/listen stream on this handler to refresh it.
        notify?.resourcesChanged();

        return {
          content: [
            {
              type: "text",
              text: `Created note ${id} (${note.category}): "${preview}"`,
            },
          ],
          structuredContent: note,
        };
      } catch (error) {
        return toolError(
          `Could not save the note (${error instanceof Error ? error.message : "unknown error"}). Nothing was stored — fix the problem and try again.`,
        );
      }
    },
  );

  // ── delete_note (DESTRUCTIVE) ──────────────────────────────────────────
  // Split from create_note on purpose: a read and a write must never share
  // one tool, so the host can treat this one differently (confirm first).
  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one note by its id. Use ONLY when the user explicitly asks to remove or delete a note — it cannot be undone. If you do not have the id, call list_notes first to find it.",
      inputSchema: z.object({
        id: idSchema,
      }),
      outputSchema: z.object({
        id: idSchema,
        deleted: z.literal(true).describe("Always true on success."),
        preview: z.string().describe("First characters of what was deleted."),
      }),
      // destructiveHint:true is what makes the host show a confirmation
      // before the call runs. Not idempotent: a second call finds nothing
      // and returns an error rather than silent success.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const who = requireCaller(identity);
      if ("isError" in who) return who;
      try {
        // Same rule as get_note: the key is built from the CALLER, so this
        // can only ever reach a note inside the caller's own namespace.
        const key = notePrefix(who) + id;
        const value = await env.NOTES.get(key);
        if (value === null) {
          return toolError(
            `No note with id "${id}" — nothing to delete. Call list_notes to see the available ids.`,
          );
        }
        const note = JSON.parse(value) as NoteRecord;
        await env.NOTES.delete(key);
        // Opposite direction of the same signal: an entry disappeared.
        notify?.resourcesChanged();
        return {
          content: [
            {
              type: "text",
              text: `Deleted note ${id}: "${makePreview(note.text)}"`,
            },
          ],
          structuredContent: {
            id,
            deleted: true as const,
            preview: makePreview(note.text),
          },
        };
      } catch (error) {
        return toolError(
          `Could not delete note ${id} (${error instanceof Error ? error.message : "unknown error"}). The note may still exist — check with get_note before retrying.`,
        );
      }
    },
  );

  // ── list_company_members (ADMIN-ONLY READ) ────────────────────────────
  // The first tool where the caller's ROLE decides, not just their
  // existence: authentication proves who you are (the token), this tool
  // adds authorization — may you? The role is the one looked up fresh from
  // the membership table on this very request (identity.ts), so a demotion
  // takes effect on the next call, not when the access token expires.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the caller's company — name, email and role (owner, admin or member). Company admins and owners only: a member calling this tool gets a 403-style error. Use when the user asks who is on their team or who can approve something.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z
          .array(
            z.object({
              userId: z.string(),
              name: z.string(),
              email: z.string(),
              role: z.string().describe("owner, admin or member."),
              joinedAt: z
                .string()
                .describe("ISO 8601 UTC timestamp of when they joined."),
            }),
          )
          .describe("One entry per member, oldest first."),
        count: z.number().int().describe("Members in this company."),
      }),
      // Reads change nothing: safe to retry, safe to auto-approve — for a
      // caller who is an admin, which the handler below checks.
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

      // AUTHORIZATION: the token proved who; this line decides whether who
      // may. owner and admin hold the same right in this bootcamp's roles.
      if (who.role !== "admin" && who.role !== "owner") {
        return toolError(
          `403 Forbidden: list_company_members is limited to company admins. Your role in this company is "${who.role}" — ask an admin or the owner to run it.`,
        );
      }

      try {
        // Company data is tenancy data: the query lives in the tenant
        // module (identity.ts), not here, and it is scoped to the caller's
        // company from the verified token — never from tool input.
        const members = await listCompanyMembers(env, who.orgId);
        const summary =
          members.length === 0
            ? "This company has no members yet."
            : `${members.length} member(s):\n${members
                .map(
                  (m) =>
                    `- ${m.name} <${m.email}> — ${m.role} (joined ${m.joinedAt})`,
                )
                .join("\n")}`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { members, count: members.length },
        };
      } catch (error) {
        return toolError(
          `Could not list company members (${error instanceof Error ? error.message : "unknown error"}). The members store may be briefly unavailable — try again.`,
        );
      }
    },
  );

  // ── resources: every note at note://{id} ─────────────────────────────
  // One registration does two jobs (the SDK's resources/list handler merges
  // registered templates' list callbacks into the list):
  //   * the PATTERN shows up in resources/templates/list as "note://{id}"
  //   * the list callback fills resources/list with the real notes, so the
  //     host's attach menu shows actual entries, not an empty pattern
  // Who controls this: the HOST/user picks what to attach — the model never
  // reads a resource on its own. That is the difference from get_note.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        // Same rule as the tools: without a verified caller there is no
        // namespace to list. Errors here surface as a JSON-RPC internal
        // error (-32603), which is what the spec wants for a failed list —
        // never an empty "no notes".
        if (!identity) {
          throw new Error(
            "resources/list refused: no verified user on this request.",
          );
        }
        const prefix = notePrefix(identity);
        const page = await env.NOTES.list({ prefix, limit: 100 });
        return {
          resources: page.keys.map((key) => {
            // Same metadata trick as list_notes: previews without value reads.
            const meta = key.metadata as NoteMetadata | undefined;
            const id = key.name.slice(prefix.length);
            return {
              uri: `note://${id}`,
              name: id,
              description: meta?.preview ?? "",
              mimeType: NOTE_MIME_TYPE,
            };
          }),
        };
      },
    }),
    {
      title: "Stockroom note",
      description:
        "One note from the account's notes, as plain text. Attach it when you want the model to work from this exact note.",
      mimeType: NOTE_MIME_TYPE,
    },
    async (uri, variables) => {
      // A read without a verified caller has no namespace to read from.
      if (!identity) {
        throw new ResourceNotFoundError(
          uri.href,
          "This resource needs a signed-in user.",
        );
      }
      // The template match is trusted only after the pattern: a client may
      // read ANY uri, and KV only holds keys shaped like an id.
      const id = variables.id;
      if (typeof id !== "string" || !ID_PATTERN.test(id)) {
        // -32602 "Invalid Params" is the spec's not-found code for resources.
        throw new ResourceNotFoundError(uri.href, "No note at that address.");
      }

      // The caller's prefix decides which note this uri maps to: the same id
      // under another user's namespace is simply not found.
      const value = await env.NOTES.get(notePrefix(identity) + id);
      if (value === null) {
        // Spec: never answer with an empty contents array — it is ambiguous
        // between "exists but empty" and "does not exist".
        throw new ResourceNotFoundError(uri.href);
      }
      const note = JSON.parse(value) as NoteRecord;

      return {
        contents: [{ uri: uri.href, mimeType: NOTE_MIME_TYPE, text: note.text }],
      };
    },
  );

  // ── prompt: summarize_notes ──────────────────────────────────────────
  // WHO PICKS IT: the user, usually from a slash/menu — not the model.
  // WHAT IT DOES: nothing. A prompt only builds messages; the work happens in
  // the model when it receives them. So this handler has no KV access and no
  // side effects — it describes the job, it does not do it.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize the account's Stockroom notes, optionally only one category.",
      // Prompt arguments travel as STRINGS only (spec), and they are validated
      // before the handler runs: a bad tag fails as -32602 instead of quietly
      // summarizing the wrong set.
      argsSchema: z.object({
        tag: z
          .enum(CATEGORIES)
          .optional()
          .describe(
            'Only summarize notes of this category ("call", "email", "meeting" or "other"). Omit to summarize every note.',
          ),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            // Written as instructions to the model: every step names the tool
            // (or resource) that performs it, so nothing is left to guessing.
            text: [
              "Prepare a summary of this account's Stockroom notes.",
              "",
              "1. Call list_notes and page through every page (pass nextCursor) so no note is missed.",
              tag
                ? `2. Keep only the notes whose category is "${tag}".`
                : "2. Consider every note, in every category.",
              "3. Call get_note for each note you kept to read its full text. The same notes are also exposed as note://{id} resources, so you may attach them instead if the host offers that.",
              "4. Write the summary: one line per note (date, category, what happened), then 2-4 bullets on what needs follow-up. Use only what the notes say — never invent customers, dates or amounts.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}
