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

const label = z.string().trim().min(1).max(80);
const ipv4 = z.string().ip({ version: "v4" }).refine(ip => !/^(0|127|22[4-9]|23\d|24\d|25\d)\./.test(ip), "Use a routed IPv4 address");
const member = z.object({
  hostId: balancingId, weight: z.number().int().min(1).max(100).default(50),
  priority: z.number().int().min(0).max(100).default(0), backup: z.boolean().default(false),
  excluded: z.boolean().default(false),
});
export const balancingConfig = z.object({
  mode: z.enum(["off", "shadow"]).default("off"),
  weights: healthWeights.default({}),
  capacity: capacityPolicy.default({}),
  stability: z.object({
    observations: z.number().int().min(2).max(6).default(2),
    hysteresis: z.number().min(0).max(40).default(8),
    cooldownSeconds: z.number().int().min(15).max(900).default(60),
  }).default({}),
  groups: z.array(z.object({
    id: balancingId, name: label, role: z.enum(["entry", "exit"]),
    members: z.array(member).min(1).max(32),
  })).max(32).default([]),
  paths: z.array(z.object({
    id: balancingId, name: label, entryGroupId: balancingId, exitGroupId: balancingId,
    entryHostId: balancingId, exitHostId: balancingId, tunnelId: balancingId,
    exitAddress: ipv4, protocols: z.array(z.enum(["tcp", "udp"])).min(1).max(2),
    targetAllowlist: z.array(ipv4).min(1).max(32), excluded: z.boolean().default(false),
  })).max(64).default([]),
  rules: z.array(z.object({
    ruleId: balancingId, pathIds: z.array(balancingId).min(1).max(8),
    recommendProtocol: z.enum(["tcp", "udp"]).optional(),
    demand: demandSchema.default({}), pinnedPathId: balancingId.nullable().default(null),
  })).max(120).default([]),
}).superRefine((config, ctx) => {
  const problem = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const unique = (values: number[], path: (string | number)[]) => {
    if (new Set(values).size !== values.length) problem(path, "Duplicate identity");
  };
  unique(config.groups.map(row => row.id), ["groups"]);
  unique(config.paths.map(row => row.id), ["paths"]);
  unique(config.rules.map(row => row.ruleId), ["rules"]);
  unique(config.capacity.upstreams.map(row => row.id), ["capacity", "upstreams"]);
  if (new Set([
    ...config.groups.flatMap(group => group.members.map(row => row.hostId)),
    ...config.capacity.upstreams.flatMap(upstream => upstream.hosts),
  ]).size > 128) problem(["groups"], "At most 128 monitored nodes");
  for (const [index, group] of config.groups.entries()) unique(group.members.map(row => row.hostId), ["groups", index, "members"]);
  for (const [index, upstream] of config.capacity.upstreams.entries()) unique(upstream.hosts, ["capacity", "upstreams", index, "hosts"]);
  const groups = new Map(config.groups.map(row => [row.id, row]));
  const paths = new Set(config.paths.map(row => row.id));
  for (const [index, path] of config.paths.entries()) {
    const entry = groups.get(path.entryGroupId);
    const exit = groups.get(path.exitGroupId);
    if (entry?.role !== "entry" || exit?.role !== "exit" || path.entryHostId === path.exitHostId ||
      !entry.members.some(node => node.hostId === path.entryHostId) || !exit.members.some(node => node.hostId === path.exitHostId)) {
      problem(["paths", index], "Entry and exit must be distinct members of their selected groups");
    }
  }
  for (const [index, rule] of config.rules.entries()) {
    unique(rule.pathIds, ["rules", index, "pathIds"]);
    if (rule.pathIds.some(id => !paths.has(id)) || (rule.pinnedPathId !== null && !rule.pathIds.includes(rule.pinnedPathId))) {
      problem(["rules", index], "Select configured paths and pin only an allowed path");
    }
  }
});

export type BalancingConfig = z.infer<typeof balancingConfig>;
export type CandidatePath = BalancingConfig["paths"][number];

export const smartBalancingPages = [
  { key: "overview", label: "调度概览" },
  { key: "nodes", label: "节点健康评分" },
  { key: "groups", label: "入口出口组管理" },
  { key: "paths", label: "路径管理" },
  { key: "capacity", label: "容量管理" },
  { key: "policy", label: "调度策略" },
  { key: "logs", label: "决策日志" },
  { key: "incidents", label: "故障管理" },
] as const;
