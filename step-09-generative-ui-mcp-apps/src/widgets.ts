import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import ordersHtml from "../dist/widgets/orders.html?raw";
import salesHtml from "../dist/widgets/sales.html?raw";
import orderFormHtml from "../dist/widgets/order-form.html?raw";
import type { TenantContext } from "./identity";
import { requireCaller } from "./toolkit";
import { orderFormReadySchema } from "./widget-data";
import { widgetUris } from "./widget-uris";

export function registerWidgets(server: McpServer, identity: TenantContext | undefined) {
  for (const { name, uri, html } of [
    { name: "Orders table", uri: widgetUris.orders, html: ordersHtml },
    { name: "Sales chart", uri: widgetUris.sales, html: salesHtml },
    { name: "Order form", uri: widgetUris.orderForm, html: orderFormHtml },
  ]) {
    server.registerResource(name, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html }],
    }));
  }

  server.registerTool(
    "open_order_form",
    {
      title: "Open order form",
      description: "Show an interactive form so the user can enter and submit a new order. Use when the user asks for a form or wants to enter the order themselves. Opening the form does not save an order.",
      inputSchema: z.object({}),
      outputSchema: orderFormReadySchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: widgetUris.orderForm } },
    },
    async () => {
      const caller = requireCaller(identity);
      if ("isError" in caller) return caller;
      return {
        content: [{ type: "text", text: "Order form ready. If your chat cannot show forms, provide the order date, customer ID, and each product SKU with its quantity. These fields can be submitted with create_order." }],
        structuredContent: { ready: true as const },
      };
    },
  );
}
