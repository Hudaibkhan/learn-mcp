// ⚠️ THIS FILE IS DELIBERATELY BAD. Do not copy anything from it.
//
// It is one tool written the wrong way, kept here so the difference from the
// real tools in src/server.ts is visible side by side. Every line below is a
// mistake on purpose. The reasons are in COMPARISON.md next to this file.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function createBadServer(): McpServer {
  const server = new McpServer({ name: "bad-notes", version: "0.1.0" });

  // BAD: the name says nothing. A model scanning a tool list sees "do_thing"
  // and has no idea when to use it.
  server.registerTool(
    "do_thing",
    {
      // BAD: no title at all — hosts show a blank label.

      // BAD: no description. The model reads name + description to choose a
      // tool, so this tool is chosen at random or never.

      // BAD: one loose schema doing two different jobs — reading notes AND
      // deleting notes share one set of fields and one set of annotations,
      // so the host cannot protect the destructive half.

      // BAD: no annotations. The host has no idea this can destroy data, so
      // it may run a delete with no confirmation.

      // BAD: no outputSchema, so the reply's shape changes every time.

      inputSchema: z.object({
        // BAD: everything is optional, nothing is limited, no explanation.
        data: z.any().optional(),
        id: z.any().optional(),
        text: z.any().optional(),
        something: z.any().optional(),
        flag: z.any().optional(),
      }),
    },
    // BAD: it throws instead of returning an error the model can act on, so
    // the user sees an opaque "internal error" and the model cannot recover.
    async (args) => {
      if (args?.delete) {
        throw new Error("bad");
      }
      return { content: [{ type: "text", text: "ok" }] };
    },
  );

  return server;
}
