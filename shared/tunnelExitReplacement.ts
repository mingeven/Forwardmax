import { z } from "zod";

const id = z.number().int().positive();
export const exitPair = z.object({ oldHostId: id, newHostId: id, rollback: z.boolean() }).strict();
export const exitBatch = exitPair.extend({
  confirmInterruption: z.literal(true),
  items: z.array(z.object({ tunnelId: id, revision: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).min(1).max(5),
}).refine(input => new Set(input.items.map(item => item.tunnelId)).size === input.items.length);
