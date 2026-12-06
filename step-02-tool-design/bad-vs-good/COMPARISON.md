# Bad tool vs good tool

One tool, two ways of writing it. The bad one is in `bad-tool.ts`; the good
one is `create_note` (and its three siblings) in `src/server.ts`.

The short version: **a tool's name, description and schema are the only things
the model sees before it decides to call.** The code itself is never read by
the model. So a badly written tool is not "ugly code" — it is an instruction the
model cannot follow.

| What | Bad (`do_thing`) | Good (`create_note`) | Why it matters |
| --- | --- | --- | --- |
| Name | `do_thing` | `create_note` | The model scans names first. "do_thing" matches no user wording, so it is picked by accident or never. `create_note` matches "note this down", "save this", "remember that". |
| Description | none | says what it does, when to use it, what comes back, and that it returns an id | The description is the contract. Without it the model guesses; with it the model knows this tool saves a note and hands back an id for later. |
| Schema | one `z.any()` field after another, all optional | `text` (1–2000 chars), `category` (one of four values, defaults to "other") | Loose fields accept anything, so mistakes pass silently and reach the store. Tight fields stop a bad call before it happens and tell the model the format it must send. |
| Read + write | one tool does both | `list_notes`/`get_note` read, `create_note`/`delete_note` write | With one tool, a harmless list and a delete share one schema and one set of annotations, so the host cannot treat them differently. Split, the host can auto-approve the reads and confirm the delete. |
| Annotations | none | `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` on every tool | These are the host's hints. No annotation means the host guesses: it may run a delete with no confirmation. `destructiveHint: true` is what makes it ask "are you sure?" first. |
| Output | shape changes every call | `outputSchema` describing id, text, category, createdAt | A fixed shape lets the caller (a program, a widget, the next tool) use the answer instead of parsing and hoping. |
| Failure | `throw new Error("bad")` | `isError: true` plus a message saying what went wrong **and what to do next** | A thrown error reaches the user as "internal error" and the model stops. A recoverable error such as *"No note with that id — call list_notes to see the available ids"* lets the model fix itself and continue. |
| Response size | "ok" (tells the model nothing) | a one-line summary **plus** structured content | The text keeps the conversation readable; the structured part is what other code consumes. Both are always returned, because some hosts only read one of them. |

## Would the good version really get called more often?

Yes, and for a plain reason: the model never sees your source code. It sees a
list of names, descriptions and input schemas, and it picks. Give it
`do_thing` with no description and it has nothing to pick on. Give it
`create_note` described as *"Save a new note, such as what a Stockroom customer
said on a call"*, and the words the user actually says — "note this down",
"remember that Ali wants a price list" — land on the right tool.

That is the whole idea of this step: write for the model reading the tool
list, not for the human reading the code.

## Rules used here

1. Name in the words users say, under 64 characters.
2. Description: what it does, when to use it, what comes back, what it does *not* do.
3. Tight schema: required fields, enums, length limits, `.describe()` on each.
4. Reads and writes in separate tools.
5. Annotations on every tool, `destructiveHint: true` on anything that removes data.
6. `outputSchema` so the reply has a fixed shape.
7. Errors return `isError` with a next step — never `throw`.
8. Small responses: paginate, preview, summarise.
9. Never tell the model how to behave inside a description ("always…", "you must…").
