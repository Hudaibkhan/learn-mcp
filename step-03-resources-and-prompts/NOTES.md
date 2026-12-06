# Step 03 — Resources and Prompts: NOTES

Live MCP endpoint: https://learn-mcp-step-03.hudaib.workers.dev/mcp

## What this step added to the server

- **Resources** — every note is readable at `note://{id}`. One `ResourceTemplate` registration does two jobs: its `list` callback fills `resources/list` with the real notes (uri, name, description preview, `mimeType: text/plain`), and the pattern itself appears in `resources/templates/list` as `note://{id}`.
- **A list-changed notification** — `create_note` and `delete_note` call `handler.notify.resourcesChanged()` (the handler lives in `src/index.ts`, so the factory passes `notify` into `createMcpServer()`), which publishes `notifications/resources/list_changed`.
- **One prompt** — `summarize_notes` with an optional `tag` argument, whose messages tell the model exactly which tools (and which resources) to use.
- The four step-2 tools are untouched, so the same data is reachable all three ways: the model can call `get_note`, the host can attach `note://{id}`, and the user can start from the prompt.

## Verified over HTTP (local `wrangler dev`)

- `resources/list` before any note: `{"resources":[]}`; after creating notes: five entries with previews.
- `resources/read` on a real note returns its text as `text/plain`; on an unknown id it returns `-32602 "No note at that address."` (the spec's resource-not-found code — never an empty `contents` array).
- Notification demo: one curl held `subscriptions/listen` open (`notifications: { resourcesListChanged: true }`), a second curl called `create_note`, and the stream delivered `ack` → `: keepalive` → `notifications/resources/list_changed`.
- `prompts/list` shows `summarize_notes` with `tag` as `required: false`; `prompts/get` returns the instruction message with or without the filter; an invalid `tag` fails as `-32602` before the handler runs.

Note on the notification's reach: the event bus is in-process, so only clients with a `subscriptions/listen` stream open on the **same handler** receive it, and a stateless Worker keeps no connection state between requests. That is acceptable here: clients re-list on their own, the signal is only a "refresh" hint, and durable per-user events arrive in step 15. Getting `subscriptions/listen` onto the modern path also needed the `_meta` envelope plus the `MCP-Protocol-Version` and `Mcp-Method` headers; without them the request is served by the 2025 fallback, which answers `-32601`.

## Client testing notes (December 2026)

**Claude (claude.ai / Claude Desktop).** Added the server as a custom connector at `https://learn-mcp-step-03.hudaib.workers.dev/mcp` with no authentication, and named it "Stockroom Notes". The connector connected and the tools worked: a new chat called `list_notes` and `create_note`, and the tool-use block appeared in the conversation. Claude's chat UI did not offer any way to attach an MCP resource or launch an MCP prompt — there is no resource picker or slash menu for them — so resources and prompts were verified with the MCP Inspector instead (`inspector-resources.png`, `inspector-prompts.png`).

**ChatGPT.** Added the same URL from `chatgpt.com/plugins` with **Add custom MCP server** (Developer Mode was removed in October 2026; authentication set to *No authentication*). The plugin installed, typing `@` in a new chat listed it, and the tools ran from there. As with Claude, ChatGPT did not surface MCP resources or prompts in the chat UI, so those two were verified in the Inspector as well.

**What this demonstrates.** Hosts differ in what they surface: both clients gave a route to the **tools**, neither gave a route to resources or prompts. That is exactly why the server keeps `list_notes` / `get_note` as a tool path to the same data — it is the portable route, while `note://{id}` and `summarize_notes` are there for hosts that do show them. Screenshots committed: `claude.png`, `chatgpt.png`, `inspector-resources.png`, `inspector-prompts.png`.

## Why MCP prompts are rarely used today, and how a skill differs

Prompts are still in the 2026-07-28 spec and are not deprecated, but few servers ship them. The practical reasons:

- **The user has to know they exist.** A prompt appears in a slash menu or a picker; if the client shows no such menu, the prompt is invisible no matter how good it is. Client support for prompts varies, so the same server feels different in Claude and ChatGPT.
- **Prompts are picked, not discovered.** Nothing in a prompt is loaded until a person chooses it, so the model never benefits from it unless the user remembers to run it.
- **They are one-shot messages.** `prompts/get` returns text and stops; there is no re-reading, no staging, and no way to hand the model a long procedure a piece at a time.

A **skill served over MCP** (step 10) changes all three:

| | Prompt | Skill |
|---|---|---|
| Who picks it | The **user** (slash menu / picker) | The **model**, when the task matches |
| When it loads | At the moment the user invokes it | When the model decides it needs it, and it can be read in stages |
| How it travels | `prompts/get` → messages in the conversation | A `skill://` **resource** read through `resources/read` |
| Why it works better across clients | Needs a prompt menu the host may not have | Rides on resources, which hosts already know how to list and attach |

Because skills ride on resources, they also reuse everything built in this step: the list, the read path, and the list-changed notification. That is why this step keeps the prompt small and lets step 10 carry the reusable know-how.

## Audit: tool, resource, or prompt?

Who controls each feature decides its primitive: **the model** picks tools, **the app or user** picks resources to attach, **the user** picks prompts.

| Feature | Should be | Why | Should it move? |
|---|---|---|---|
| `list_notes` | **Tool** | The model chooses when to look, and the answer depends on arguments it picks (`limit`, `cursor`). Paginating with a cursor is an operation, not a fixed address. | No. `resources/list` also returns the notes, but for a different reader: the host's attach menu. Same data, two consumers. |
| `get_note` | **Tool** | The model decides mid-task that it needs one note's full text, and passes the id it just learned from `list_notes`. | No, although it is the closest call: `resources/read note://{id}` returns the same text. Keep the tool because (a) not every host shows resources, so a tool is the portable route to the same data, and (b) the model must be able to fetch on demand rather than wait for a person to attach something. |
| `create_note` | **Tool** | It writes. Resources are read-only by definition, and a prompt cannot have side effects. | Never. |
| `delete_note` | **Tool (destructive)** | `destructiveHint: true` is what makes the host confirm first; that annotation exists only on tools. | Never. |
| `note://{id}` | **Resource** | Data with a stable address, chosen by the person who wants it in the conversation — "attach this account's note" is an app/user action, not a model decision. | No. |
| `summarize_notes` | **Prompt** | A task the user starts from a menu, with an optional filter — the definition of user-controlled. | **Yes, eventually:** for step 10, reusable procedures like this one should ship as a skill over MCP instead, because the model then loads it when the task needs it and it works in clients that show no prompt menu. The step keeps a small prompt on purpose so the difference is visible. |
| `notify.resourcesChanged()` | Not a primitive — a **notification** on the resources capability | It only says "the list you cached is stale, refresh it." It carries no data and performs no action. | No. Notifications belong to whichever list they describe: this one is attached to `create_note`/`delete_note` because those are the events that change the list. |

**Anything worth moving?** Nothing today. The only real tension is `get_note` versus `resources/read`, and the resolution is deliberate duplication: a tool for the model, a resource for the person, both reading the same KV key. One future improvement would be `notify.resourceUpdated(uri)` when a note's text changes, so an already-attached copy can refresh — notes are currently immutable after creation, so there is nothing to push yet.

## Reflection

1. **What I learned:** I learned how to decide between a tool, a resource and a prompt. The same note is now reachable three ways — `get_note` for the model, `note://{id}` for the person attaching it, and `summarize_notes` for a user starting a summary — and writing the audit made me explain why each feature stayed where it is instead of moving.
2. **What was hard and how I got past it:** Getting the list-changed notification to appear was hardest. My `subscriptions/listen` request kept failing with "method not found"; the cause was that without the `_meta` protocol envelope the request was served by the 2025 fallback path, which has no such method. Adding the envelope plus the `MCP-Protocol-Version` and `Mcp-Method` headers fixed it, and the stream then showed `ack` followed by `notifications/resources/list_changed`.
3. **What I will learn next on my own:** I want to understand subscriptions and consistency properly — why a notification only reaches an open stream on the same handler, and why Cloudflare KV's `list()` took a few seconds to show a note I had just created while the single-key read returned it immediately.
