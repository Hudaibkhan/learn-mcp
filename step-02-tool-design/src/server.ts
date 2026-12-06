import { McpServer } from "@modelcontextprotocol/server";
// The Worker's bindings (KV, and later D1/Hyperdrive) are NOT handed to the
// factory — Cloudflare's official pattern is to import them from
// "cloudflare:workers", which always resolves to the current request's env.
import { env } from "cloudflare:workers";
import { z } from "zod";

// ── Where the notes live ──────────────────────────────────────────────────
// Cloudflare may run many copies of this Worker at once. A note kept in the
// Worker's memory would only exist for whichever copy happened to answer the
// "create" call — the next "list" call may land on a different copy and see
// nothing. So every tool reads and writes the SAME KV namespace through the
// NOTES binding (wrangler.jsonc), which every copy can reach.
//
// No auth yet: step 4 adds sign-in and per-user keys. For now there is one
// shared namespace, and key prefixes are what will scope it later.

// Key layout: the id IS the key, and ids start with "note_" so a single
// list(prefix: "note_") returns exactly the notes and nothing else.
const KEY_PREFIX = "note_";

// Ids are time-sortable: base36 milliseconds, padded to a fixed width, plus
// 8 random hex characters. KV list returns keys in lexicographic order, so
// fixed-width timestamps give us "newest first" without reading any values.
// e.g. "note_2gyn9k1x_4f9a2b71"
const ID_PATTERN = /^note_[0-9a-z]{9}_[0-9a-f]{8}$/;
const idSchema = z
  .string()
  .regex(ID_PATTERN)
  .describe(
    'A note id as returned by create_note or list_notes, e.g. "note_2gyn9k1x_4f9a2b71".',
  );

const CATEGORIES = ["call", "email", "meeting", "other"] as const;
const categorySchema = z.enum(CATEGORIES);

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

function makePreview(text: string): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

// The server FACTORY: called once per request, so nothing here survives the
// request. Tools close over the KV binding (via "cloudflare:workers"), never
// over request data.
export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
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
      try {
        const page = await env.NOTES.list({
          prefix: KEY_PREFIX,
          limit,
          cursor,
        });

        const notes = page.keys.map((key) => {
          // list() returns metadata written alongside each value — no reads.
          const meta = key.metadata as NoteMetadata | undefined;
          return {
            id: key.name,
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
      try {
        const value = await env.NOTES.get(id);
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
      try {
        // Zod's min(1) still allows whitespace-only strings — check for real
        // content and fail with something the model can correct.
        if (text.trim().length === 0) {
          return toolError(
            "The note's text is empty. Send the actual note content, e.g. \"called Ali at Karachi Foods, wants a price list on Friday\".",
          );
        }

        const id = `note_${Date.now().toString(36).padStart(9, "0")}_${crypto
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
        // can show previews without reading this value back.
        await env.NOTES.put(id, JSON.stringify(note), {
          metadata: {
            preview,
            category: note.category,
            createdAt: note.createdAt,
          } satisfies NoteMetadata,
        });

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
      try {
        const value = await env.NOTES.get(id);
        if (value === null) {
          return toolError(
            `No note with id "${id}" — nothing to delete. Call list_notes to see the available ids.`,
          );
        }
        const note = JSON.parse(value) as NoteRecord;
        await env.NOTES.delete(id);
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

  return server;
}
