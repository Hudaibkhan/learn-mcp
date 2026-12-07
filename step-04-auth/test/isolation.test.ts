import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { RequestIdentity } from "../src/identity";
import { authInfoFor, callTool } from "./mcp-client";

// Two people, two companies — nothing shared but the KV namespace they both
// point at, which is exactly what these tests check. The identities are
// injected the way index.ts's guard would attach them after verifying a
// token: userId and company from the token, role looked up per request.
const alice: RequestIdentity = {
  userId: "user_alice",
  orgId: "org_acme",
  role: "owner",
};
const bob: RequestIdentity = {
  userId: "user_bob",
  orgId: "org_globex",
  role: "member",
};

describe("each user's notes stay that user's", () => {
  it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const { result } = await callTool(
      "create_note",
      { text: "alice secret pricing call" },
      1,
      authInfoFor(alice),
    );
    expect(result.isError).toBeUndefined();
    const note = result.structuredContent as { id: string };

    // Read the KV key DIRECTLY: this is the exact layout the brief requires,
    // while the client only ever sees the bare id.
    const key = `org:${alice.orgId}:user:${alice.userId}:note:${note.id}`;
    const raw = await env.NOTES.get(key);
    expect(raw, `expected key ${key} to exist`).not.toBeNull();
    expect(JSON.parse(raw!).text).toBe("alice secret pricing call");
    // And no note lives at a bare, un-namespaced key any more.
    expect(await env.NOTES.get(note.id)).toBeNull();
  });

  it("another user can neither read the note nor see it in a list", async () => {
    const created = await callTool(
      "create_note",
      { text: "alice only" },
      1,
      authInfoFor(alice),
    );
    const noteId = (created.result.structuredContent as { id: string }).id;

    // Bob's key for Alice's id does not exist — guessing a foreign id is
    // "not found", never someone else's note.
    const read = await callTool(
      "get_note",
      { id: noteId },
      2,
      authInfoFor(bob),
    );
    expect(read.result.isError).toBe(true);
    expect(read.result.content[0]?.text).toContain("No note with id");

    // Bob's list is scoped to HIS prefix: Alice's note is elsewhere, not
    // filtered out after the fact.
    const list = await callTool("list_notes", {}, 3, authInfoFor(bob));
    const notes = (
      list.result.structuredContent as { notes: Array<{ id: string }> }
    ).notes;
    expect(notes.some((n) => n.id === noteId)).toBe(false);
  });
});

describe("the admin tool refuses non-admins", () => {
  it("gives a member a 403-style error", async () => {
    const { result } = await callTool(
      "list_company_members",
      {},
      1,
      authInfoFor(bob),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("403");
    expect(result.content[0]?.text).toContain("member");
  });

  it("lets an owner through to their own company's list", async () => {
    // Seed the real rows the query joins: an owner is only an owner because
    // a membership row says so — the test proves the JOIN, not just an empty
    // array from an empty table.
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).bind(alice.userId, "Alice", "alice@acme.test", now, now),
      env.DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
      ).bind(alice.orgId, "Acme", "acme", now),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("member_seed", alice.orgId, alice.userId, "owner", now),
      // Bob belongs to a DIFFERENT company: his membership row must never
      // appear in Alice's list — the query is scoped by her orgId, not by
      // "return every member the database has".
      env.DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).bind(bob.userId, "Bob", "bob@globex.test", now, now),
      env.DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
      ).bind(bob.orgId, "Globex", "globex", now),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("member_seed_bob", bob.orgId, bob.userId, "member", now),
    ]);

    const { result } = await callTool(
      "list_company_members",
      {},
      2,
      authInfoFor(alice),
    );
    // No 403: the role gate passed and the query ran for HER company.
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    const structured = result.structuredContent as {
      members: Array<{ userId: string; email: string; role: string }>;
      count: number;
    };
    expect(structured.count).toBe(1);
    // Bob exists — just not in HER company.
    expect(structured.members.some((m) => m.userId === bob.userId)).toBe(false);
    expect(structured.members[0]?.userId).toBe(alice.userId);
    expect(structured.members[0]?.email).toBe("alice@acme.test");
    expect(structured.members[0]?.role).toBe("owner");
  });
});
