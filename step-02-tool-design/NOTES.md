**Live MCP URL:** `https://learn-mcp-step-02.hudaib.workers.dev/mcp`

# Step 02 — Designing Good Tools: Notes

## What was built

The step 1 server refactored into a small "notes" toolset for Stockroom, with the
design decisions the book's tool-design lessons ask for:

- Four tools, reads and writes kept in separate tools:
  - `list_notes` — one page of previews + ids, newest first (`limit` 1–50, `cursor`
    pagination). Never full text: previews come from **KV metadata**, so listing
    reads zero values and the model's context stays small.
  - `get_note` — one note in full by id. The id is a Zod `regex`
    (`note_<9 base36 ms>_<8 hex>`), so a malformed id is rejected before it is sent.
  - `create_note` — `text` (1–2000 chars) and `category` as an enum
    (`call`/`email`/`meeting`/`other`, defaults to `other`), plus a whitespace-only
    check that Zod's `min(1)` cannot catch.
  - `delete_note` — split from `create_note` so the host can treat it differently.
- Annotations on every tool: `readOnlyHint` true on the two reads,
  `destructiveHint: true` only on `delete_note`, `idempotentHint` false on
  `create_note`/`delete_note`, `openWorldHint: false` everywhere.
- Every tool returns `structuredContent` (validated by an `outputSchema`) **and** a
  short text summary, because some hosts only read one of the two.
- Errors are recoverable: no `throw` anywhere in a tool. A miss returns
  `isError: true` with what happened **and the next step** ("No note with id … call
  list_notes to see the available ids").
- Data lives in **Workers KV**, not in memory: namespace `learn-mcp-step-02-notes`
  behind the `NOTES` binding, read through `import { env } from "cloudflare:workers"`
  (the official pattern — the per-request factory is never handed the bindings).
- Ids are time-sortable, so KV's lexicographic key order gives "newest first"
  without reading a single value.
- `bad-vs-good/` holds the deliberately badly designed tool (`do_thing`) and
  `COMPARISON.md`, the side-by-side table for the step's outline item 7.

`compatibility_date` 2026-12-05 (the day in **UTC**), no `nodejs_compat`.

## Run locally

```bash
cd step-02-tool-design
npm install          # use --legacy-peer-deps if npm hits the arborist edgesOut crash
npm run dev          # http://127.0.0.1:8787  (use 127.0.0.1, not localhost)
```

The KV namespace is created once per step (not in the repo):

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes
```

and its id goes into `wrangler.jsonc` under `kv_namespaces` with the binding `NOTES`.

## Test

```bash
npm run typecheck    # wrangler types && tsc — exit 0
npm test             # 2 passed
```

`test/stateless.test.ts` sends 20 concurrent `create_note` calls through the real
`worker.fetch()` and asserts each response carries **its own** text and that all 20
ids are distinct (statelessness + no overwrites in KV), then checks that an unknown
id comes back as a recoverable `isError` naming `list_notes`, not a thrown exception.

## Deploy

```bash
npm run deploy       # worker: learn-mcp-step-02
```

Version `3a563eee-7902-4506-a979-119b70982bc4`, bindings listed by Wrangler:
`env.NOTES (f0f5de8abb0b45ef8a3721bd56993fea) — KV Namespace`.

## Live checks (JSON-RPC against the deployed URL)

`tools/list` returned all four tools with the right annotations:

```
list_notes    readOnly=True  destructive=False
get_note      readOnly=True  destructive=False
create_note   readOnly=False destructive=False
delete_note   readOnly=False destructive=True
```

Round trip: `create_note` → id `note_0mxbm4pz2_cb65e704` → `list_notes` (previews
only) → `get_note` (full text with category + ISO timestamp) → `get_note` with a
wrong id (`isError: True`, message points at `list_notes`) → `delete_note` →
`list_notes` again.

## Connect in clients

Connector name: **Stockroom Notes**. The Claude Free plan allows only one custom
connector, so the step 01 connector was removed before adding:

`https://learn-mcp-step-02.hudaib.workers.dev/mcp`

- claude.ai: Settings → Connectors → Add custom connector
- ChatGPT: Settings → Plugins → custom MCP server

Five prompts were tried in both clients, worded the way a user would and without
naming any tool. Results:

| Prompt (user wording) | Tool picked | Result |
| --- | --- | --- |
| "Note this down: called Ali at Karachi Foods, he wants a price list on Friday." | `create_note` | Note saved |
| "What notes do I have?" | `list_notes` | 3 notes listed (three duplicate test runs); the model also spotted that they were duplicates |
| "Read me the third one." | `get_note` | Full note with category and date |
| "Delete that note about Karachi Foods." | `delete_note` | Model reported it gone and 2 notes remain |
| "Please save a note for a customer named Acme Technologies … interested in our inventory management solution and would like a product demo next week …" | `create_note` | Saved with category `other` (the default) — screenshot |

Screenshots: `claude.png` and `chatgpt.png`, both showing the Acme Technologies
prompt and the note that was saved.

## Issues hit (and fixes)

- **`compatibility_date` rejected as "in the future"** — I set `2026-12-06` from the
  machine's local date at ~01:00 PKT, but UTC was still `2026-12-05`. Miniflare
  refused to start the test pool. Fixed by taking the date in UTC. This is exactly
  the trap the step's practice question 6 describes.
- **`env` never reaches the per-request factory** — the factory context is only
  `{ era, authInfo, requestInfo }`. Cloudflare's documented answer is
  `import { env } from "cloudflare:workers"`, which resolves to the current
  request's bindings from anywhere, so the handler still stays at module scope.
- **Test failed with `Cannot index into a null array`** — my own PowerShell script
  had a parameter named `$args`, which is a reserved automatic variable in
  PowerShell, so nothing bound to it. Renamed it to `$toolArgs`. The server had
  been answering correctly all along (raw body confirmed `status 200` + JSON-RPC).
- **`list_notes` still showed a note right after `delete_note`** — KV is eventually
  consistent: `get_note` on the deleted id returned "No note with id" immediately,
  but the list caught up only after about a minute (KV propagates within 60 s).
  Expected behaviour for this store, and the step's README says notes do not need
  instant global sync.
- **npm arborist crash** again → `npm install --legacy-peer-deps`.
- **4 high-severity dev-only advisories** (`ws` via `miniflare`/`wrangler`), local
  dev server only — never bundled into the deployed Worker.

## Reflection

**Learned:** The data now lives in one place instead of inside whichever Worker
copy happened to answer, and that is what the whole step is about. Before, when
the notes were kept in the Worker's own memory, every call could land on a
different copy — so Claude, ChatGPT and the next request would each see something
different, and there was no single answer anyone could agree on. With Workers KV
there is one shared store: the note I create from Claude is the same note ChatGPT
lists a second later, because both are reading the same namespace rather than the
memory of one process. That is also why the store is eventually consistent — the
new note reached the list about a minute after `delete_note` had already removed
it (the deleted id returned "No note with id" straight away). One shared source of
truth, with a small delay, beats many disagreeing ones.

**Hard:** The `compatibility_date` was rejected as being in the future. I set it
from the machine's local date at about 01:00 PKT, when Karachi was already on
6 December but UTC was still on 5 December. Miniflare refused to start the test
pool with `Compatibility date "2026-12-06" is in the future and unsupported`, so
nothing would run at all. I got past it by printing the UTC date next to the local
one, seeing the gap, and setting `2026-12-05` instead — the rule is the day **in
UTC**, never the day on my clock. The same trap is practice question 6 of this
step.

**Next on my own:** Read book lesson 17.3 (What should a tool say when it fails?)
properly, and check my own error messages against it — every tool here ends with
"a call list_notes to see the available ids" style advice, but I have not yet
compared that with the lesson's own examples, so I do not know if my wording is
actually the recommended pattern or just something that sounds right.
