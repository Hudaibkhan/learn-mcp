import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The server FACTORY: the handler calls this on every request and gets a
// brand-new McpServer. Nothing created here survives the request, so two
// concurrent requests can never see each other's data.
export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  // greet: a pure function of its input, so it changes nothing (readOnly)
  // and returns the same result every time (idempotent).
  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        "Return a friendly greeting for a named person. Use this when the user asks you to greet someone or say hello on their behalf, for example greeting a new Stockroom customer or a teammate.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(200)
          .describe('The name of the person to greet, e.g. "Amina".'),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting sentence."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  // get_time: reads the clock only, so it is never destructive. It is NOT
  // marked idempotent, because two calls a minute apart return different times.
  server.registerTool(
    "get_time",
    {
      title: "Get time",
      description:
        "Return the current date and time in a given IANA time zone, plus the same instant in UTC. Use this when the user asks what time or date it is, in a specific region. Defaults to UTC when no time zone is given.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe(
            'IANA time zone identifier, e.g. "Asia/Karachi" or "America/New_York". Defaults to "UTC".',
          ),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The resolved time zone actually used."),
        localTime: z
          .string()
          .describe("Human-readable date and time in that time zone."),
        utcTime: z
          .string()
          .describe("The same instant as an ISO 8601 UTC timestamp."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      // Validate the zone with Intl itself instead of a regex: it knows the
      // full IANA database and throws RangeError for anything unknown.
      let localTime: string;
      try {
        localTime = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // Recoverable error: tell the model what to fix instead of throwing,
        // so the client shows a clear message and the model can retry.
        return {
          content: [
            {
              type: "text",
              text: `Unknown time zone "${zone}". Pass an IANA time zone identifier such as "Asia/Karachi", "Europe/Berlin" or "America/New_York", or omit it for UTC.`,
            },
          ],
          isError: true,
        };
      }

      const result = {
        timezone: zone,
        localTime,
        utcTime: now.toISOString(),
      };
      return {
        content: [{ type: "text", text: `${localTime} (${zone})` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
