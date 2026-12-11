import type { App } from "@modelcontextprotocol/ext-apps";
import React, { useRef, useState } from "react";
import { ordersPageSchema } from "../src/widget-data";
import { displayNumber, mount, resultMessage, useToolResult, WidgetStatus } from "./host";

function Orders({ app }: { app: App }) {
  const initial = useToolResult(app, ordersPageSchema);
  const [pages, setPages] = useState<Array<NonNullable<typeof initial.data>>>([]);
  const [pageIndex, setPageIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestInFlight = useRef(false);
  const page = pages[pageIndex - 1] ?? initial.data;
  if (initial.error || !page) return <WidgetStatus error={initial.error} />;

  async function nextPage() {
    if (requestInFlight.current || !page?.nextCursor || !initial.input) return;
    if (pages[pageIndex]) { setPageIndex(pageIndex + 1); return; }
    requestInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...initial.input, cursor: page.nextCursor },
      });
      if (result.isError) { setError(resultMessage(result, "Orders could not be loaded.")); return; }
      const parsed = ordersPageSchema.safeParse(result.structuredContent);
      if (!parsed.success) { setError("The next page was returned in an unexpected format."); return; }
      setPages([...pages, parsed.data]);
      setPageIndex(pageIndex + 1);
    } catch {
      setError("Could not load the next page. Try again.");
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  return <main>
    <h1>Orders</h1>
    <p className="detail">{page.filters}</p>
    {page.orders.length === 0 ? <p>No matching orders.</p> : <div className="table-scroll" tabIndex={0} role="region" aria-label="Orders table">
      <table aria-label="Orders">
        <thead><tr>{["Order", "Date", "Customer", "Lines", "Total"].map((label) =>
          <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{page.orders.map((order) => <tr key={order.order_id}>
          <th scope="row">#{order.order_id}</th><td>{order.order_date}</td><td>{order.customer}</td>
          <td>{order.items}</td><td>{displayNumber(order.total)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {(page.nextCursor || pageIndex > 0) && <nav aria-label="Orders pagination">
      <button type="button" disabled={busy || pageIndex === 0} onClick={() => {
        setError("");
        setPageIndex(pageIndex - 1);
      }}>Previous</button>
      <span role="status">Page {pageIndex + 1}</span>
      <button type="button" onClick={() => void nextPage()} disabled={busy || !page.nextCursor || !initial.input}>
        {busy ? "Loading…" : "Next"}
      </button>
    </nav>}
    {error && <p role="alert">{error}</p>}
  </main>;
}

mount("Stockroom orders", Orders);
