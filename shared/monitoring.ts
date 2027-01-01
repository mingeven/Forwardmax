import { z } from "zod";

const bandwidth = z.number().finite().positive().max(10_000_000).nullable().default(null);
const nic = z.string().regex(/^[\w.:-]{1,15}$/).nullable().default(null);
export const monitoringRoles = ["entry", "exit", "relay"] as const;
export const monitoringCapacitySchema = z.object({
  ratedIn: bandwidth, ratedOut: bandwidth,
  availableIn: bandwidth, availableOut: bandwidth,
  limitIn: bandwidth, limitOut: bandwidth, limitTotal: bandwidth,
  reserve: z.number().finite().min(0).max(10_000_000).default(0),
  type: z.enum(["dedicated", "shared"]).default("dedicated"),
  warning: z.number().int().min(1).max(100).default(70),
  critical: z.number().int().min(1).max(100).default(90),
  interface: nic, publicInterface: nic, privateInterface: nic,
  roles: z.array(z.enum(monitoringRoles)).max(3).default([]),
  maintenance: z.boolean().default(false),
}).refine(value => value.warning < value.critical, { path: ["critical"], message: "Critical threshold must exceed warning threshold" });
export type MonitoringCapacity = z.infer<typeof monitoringCapacitySchema>;
export const defaultMonitoringCapacity = monitoringCapacitySchema.parse({});

export const monitoringPages = [
  { key: "hosts", label: "主机监控" },
  { key: "rules", label: "转发监控" },
  { key: "links", label: "链路监控" },
  { key: "events", label: "异常事件" },
] as const;
export type MonitoringPage = typeof monitoringPages[number]["key"];

export const monitoringFreshnessMs = 12_000;

export const protocolHistoryBucketMs = 300_000;

type MonitoringPoint = { at: number; rx: number | null; tx: number | null };

// Historical queries omit empty buckets. Break the line once per gap, even
// for a long outage, without synthesizing zeros or allocating the whole range.
export function monitoringHistorySeries(rows: MonitoringPoint[], intervalMs: number) {
  const result: MonitoringPoint[] = [];
  for (const row of rows) {
    const previous = result.at(-1);
    if (previous && intervalMs > 0 && row.at - previous.at >= 2 * intervalMs) {
      result.push({ at: previous.at + intervalMs, rx: null, tx: null });
    }
    result.push(row);
  }
  return result;
}

export function monitoringMbps(bytes: number, milliseconds: number) {
  return bytes * 8 / milliseconds / 1000;
}

export function evaluateMonitoringCapacity(config: MonitoringCapacity, input: number | null, output: number | null) {
  // Published capacity is only usable for a dedicated link when no conservative estimate was set.
  const capacityIn = config.availableIn ?? (config.type === "dedicated" ? config.ratedIn : null);
  const capacityOut = config.availableOut ?? (config.type === "dedicated" ? config.ratedOut : null);
  const direction = (use: number | null, capacity: number | null, limit: number | null) => {
    const ceiling = capacity === null ? null : Math.min(capacity, limit ?? capacity);
    return {
      capacity,
      usedPercent: use === null || capacity === null ? null : use * 100 / capacity,
      remaining: use === null || capacity === null ? null : Math.max(0, capacity - use),
      schedulable: use === null || ceiling === null || config.maintenance ? null : Math.max(0, ceiling - use - config.reserve),
      overLimit: use !== null && limit !== null && use > limit,
    };
  };
  const rx = direction(input, capacityIn, config.limitIn);
  const tx = direction(output, capacityOut, config.limitOut);
  const both = input === null || output === null ? null : input + output;
  const totalPercent = config.limitTotal === null || both === null ? null : both * 100 / config.limitTotal;
  const values = [rx.usedPercent, tx.usedPercent, totalPercent].filter((value): value is number => value !== null);
  const peak = values.length ? Math.max(...values) : null;
  const status = config.maintenance ? "maintenance" : rx.overLimit || tx.overLimit || (peak !== null && peak >= config.critical) ? "critical"
    : peak === null ? "unknown" : peak >= config.warning ? "warning" : "normal";
  return { rx, tx, status, peak, combinedHeadroom: config.maintenance || config.limitTotal === null || both === null
    ? null : Math.max(0, config.limitTotal - both - config.reserve) } as const;
}

export const monitoringBusinessInput = z.object({
  name: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(64).regex(/^[\p{L}\d_-]+$/u),
  studio: z.string().trim().max(128),
  notes: z.string().trim().max(1024),
  normalMbps: bandwidth,
  peakMbps: bandwidth,
  enabled: z.boolean(),
  priority: z.number().int().min(0).max(100),
  ruleIds: z.array(z.number().int().positive()).max(100),
});
export const monitoringMarks = ["live_started", "live_ended", "pk_started", "pk_ended", "cohost", "network_issue"] as const;
