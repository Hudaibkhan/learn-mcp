import { z } from "zod";

export const ordersPageSchema = z.object({
  orders: z.array(z.object({
    order_id: z.number().int(),
    order_date: z.string(),
    customer: z.string(),
    items: z.number().int(),
    total: z.unknown(),
  })),
  count: z.number().int(),
  nextCursor: z.string().nullable(),
  filters: z.string(),
});

export const salesSummarySchema = z.object({
  by: z.enum(["month", "product", "customer"]),
  rows: z.array(z.record(z.string(), z.unknown())),
  count: z.number().int(),
  filters: z.string(),
});

export const orderFormReadySchema = z.object({ ready: z.literal(true) });
