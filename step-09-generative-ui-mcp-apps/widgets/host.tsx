import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { z } from "zod";

type Result = Awaited<ReturnType<App["callServerTool"]>>;
type Snapshot = {
  input?: Record<string, unknown>;
  result?: Result;
  error?: string;
};

export function resultMessage(result: Result, fallback: string) {
  return result.content?.find((item) => item.type === "text")?.text || fallback;
}

export function useToolResult<T>(app: App, schema: z.ZodType<T>) {
  const [snapshot, setSnapshot] = useState<Snapshot>({});
  useEffect(() => {
    app.ontoolinput = ({ arguments: input }) => setSnapshot((previous) => ({ ...previous, input: input ?? {} }));
    app.ontoolresult = (result) => setSnapshot((previous) => ({ ...previous, result }));
    app.ontoolcancelled = () => setSnapshot({ error: "The request was cancelled." });
    app.onhostcontextchanged = ({ theme, styles }) => {
      if (theme) applyDocumentTheme(theme);
      if (styles?.variables) applyHostStyleVariables(styles.variables);
    };
    void app.connect().then(() => {
      const context = app.getHostContext();
      if (context?.theme) applyDocumentTheme(context.theme);
      if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
    }).catch(() => setSnapshot({ error: "Could not connect to the chat. Try opening the widget again." }));
  }, [app]);

  if (snapshot.error) return { error: snapshot.error };
  if (!snapshot.result) return {};
  if (snapshot.result.isError) return { error: resultMessage(snapshot.result, "The tool returned an error.") };
  const parsed = schema.safeParse(snapshot.result.structuredContent);
  return parsed.success
    ? { data: parsed.data, input: snapshot.input }
    : { error: "This widget received an unexpected tool result. Ask the chat to try again." };
}

export function WidgetStatus({ error }: { error?: string }) {
  return error ? <p role="alert">{error}</p> : <p role="status">Loading…</p>;
}

export function mount(name: string, Widget: React.ComponentType<{ app: App }>) {
  const root = document.getElementById("root");
  if (!root) throw new Error("Widget root is missing.");
  createRoot(root).render(<Widget app={new App({ name, version: "1.0.0" }, {})} />);
}

export function displayNumber(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return "—";
  const number = Number(value);
  return Number.isFinite(number) ? new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(number) : "—";
}
