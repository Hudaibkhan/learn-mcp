import type { App } from "@modelcontextprotocol/ext-apps";
import React, { useRef, useState } from "react";
import { orderFormReadySchema } from "../src/widget-data";
import { mount, resultMessage, useToolResult, WidgetStatus } from "./host";

function OrderForm({ app }: { app: App }) {
  const { data, error: loadError } = useToolResult(app, orderFormReadySchema);
  const [lineIds, setLineIds] = useState([0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const requestInFlight = useRef(false);
  const nextLineId = useRef(1);
  if (!data) return <WidgetStatus error={loadError} />;
  if (receipt) return <main><h1>Order saved</h1><p role="status">{receipt}</p></main>;

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requestInFlight.current || receipt) return;
    const fields = new FormData(event.currentTarget);
    const items = lineIds.map((id) => ({
      sku: String(fields.get("sku-" + id)).trim(),
      quantity: Number(fields.get("quantity-" + id)),
    }));
    if (items.some(({ sku }) => !sku)) { setError("Enter a product SKU for every line."); return; }

    requestInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          order_date: fields.get("order_date"),
          customer_id: Number(fields.get("customer_id")),
          items,
        },
      });
      if (result.isError) {
        setError(resultMessage(result, "The order could not be saved."));
      } else {
        setReceipt(resultMessage(result, "The order was saved."));
      }
    } catch {
      setError("Chat did not confirm the order was saved. Check recent orders before submitting again.");
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  return <main>
    <h1>New order</h1>
    <form onSubmit={(event) => void submit(event)}>
      <fieldset disabled={busy}>
        <legend>Order details</legend>
        <div className="fields">
          <label>Order date<input type="date" name="order_date" required
            max={new Date().toISOString().slice(0, 10)} defaultValue={new Date().toISOString().slice(0, 10)} /></label>
          <label>Customer ID<input type="number" name="customer_id" required min={1} step={1} /></label>
        </div>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Products</legend>
        {lineIds.map((id, index) => <div className="fields order-line" key={id}>
          <label>SKU<input name={"sku-" + id} required maxLength={64} /></label>
          <label>Quantity<input type="number" name={"quantity-" + id} required min={1} max={1000} defaultValue={1} /></label>
          <button type="button" aria-label={"Remove product " + (index + 1)} disabled={lineIds.length === 1}
            onClick={() => setLineIds(lineIds.filter((value) => value !== id))}>Remove</button>
        </div>)}
        <button type="button" disabled={lineIds.length >= 50} onClick={() => setLineIds([...lineIds, nextLineId.current++])}>Add product</button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <button className="primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Submit order"}</button>
    </form>
  </main>;
}

mount("Stockroom order form", OrderForm);
