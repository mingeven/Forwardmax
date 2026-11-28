import { z } from "zod";

export const healthMetrics = ["bandwidth", "rtt", "retransmits", "congestion", "connection", "cpu", "memory", "stability"] as const;
export type HealthMetric = typeof healthMetrics[number];
const weight = (value: number) => z.number().finite().min(0).max(100).default(value);
export const healthWeights = z.object({
  bandwidth: weight(20), rtt: weight(15), retransmits: weight(15), congestion: weight(15),
  connection: weight(10), cpu: weight(8), memory: weight(7), stability: weight(10),
}).refine(weights => Object.values(weights).some(value => value > 0), "At least one weight must be positive");
export type HealthWeights = z.infer<typeof healthWeights>;
export const defaultHealthWeights = healthWeights.parse({});
