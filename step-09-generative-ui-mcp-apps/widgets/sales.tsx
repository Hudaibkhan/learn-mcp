import type { App } from "@modelcontextprotocol/ext-apps";
import React from "react";
import { salesSummarySchema } from "../src/widget-data";
import { displayNumber, mount, useToolResult, WidgetStatus } from "./host";

function Sales({ app }: { app: App }) {
  const { data, error } = useToolResult(app, salesSummarySchema);
  if (!data) return <WidgetStatus error={error} />;
  const titles = { month: "Revenue by month", product: "Top products by revenue", customer: "Top customers by revenue" };
  const points = data.rows.map((row) => ({
    id: String(row.month ?? row.sku ?? row.customer_id),
    label: data.by === "month" ? String(row.month) : String(row.name),
    revenue: Number(row.revenue),
  })).filter(({ revenue }) => Number.isFinite(revenue));
  const maximum = Math.max(1, ...points.map(({ revenue }) => Math.abs(revenue)));

  return <main>
    <h1>{titles[data.by]}</h1>
    <p className="detail">{data.filters}</p>
    {points.length === 0 ? <p>No sales for this period.</p> : <ul className="chart" aria-label={titles[data.by]}>
      {points.map((point) => <li key={point.id}>
        <div><span>{point.label}</span><strong>{displayNumber(point.revenue)}</strong></div>
        <div className="bar-track" aria-hidden="true">
          <div className="bar" style={{ width: (Math.abs(point.revenue) / maximum * 100) + "%" }} />
        </div>
      </li>)}
    </ul>}
  </main>;
}

mount("Stockroom sales", Sales);
