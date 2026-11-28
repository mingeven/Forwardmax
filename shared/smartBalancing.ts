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

export const balancingId = z.number().int().positive().max(2_147_483_647);
const mbps = z.number().finite().positive().max(10_000_000);
export const demandSchema = z.object({
  normalMbps: mbps.default(7), peakMbps: mbps.default(12),
}).refine(demand => demand.normalMbps <= demand.peakMbps, "Peak bitrate must cover normal bitrate");

export const capacityPolicy = z.object({
  reservePercent: z.number().finite().min(0).max(95).default(25),
  upstreams: z.array(z.object({
    id: balancingId, name: z.string().trim().min(1).max(64),
    hosts: z.array(balancingId).min(1).max(64), uploadMbps: mbps, downloadMbps: mbps,
  })).max(32).default([]),
});
