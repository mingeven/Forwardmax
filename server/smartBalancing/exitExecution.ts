import { isIPv4 } from "node:net";
import { z } from "zod";
import { balancingConfig, balancingId } from "../../shared/smartBalancing";
import { getTunnelById, getTunnelExitNodes } from "../repositories/tunnelRepository";
import { getHostGroupById } from "../repositories/hostGroupRepository";
import { getLatestTunnelLatencySeries } from "../repositories/metricsRepository";
import { getBalancingTelemetry } from "../repositories/monitoringRepository";
import { getSetting, setSetting } from "../repositories/settingsRepository";
import { isTunnelRuntimeHostReady } from "../tunnelRuntimeStatus";
import { seamlessBackgroundPaused } from "../seamlessMigrationState";
import { buildCapacity, type CapacityInput } from "./decisions";
import { remainingCapacity } from "./capacity";
import { pathHealth } from "./paths";
import { nodeHealth } from "./telemetry";
import { readBalancingConfig } from "./service";

const key = "exit-execution:v1:config";
export const exitExecutionConfig = z.object({
  mode: z.enum(["off", "isolated"]).default("off"),
  peakMbps: z.number().finite().positive().max(10_000).default(12),
  tunnels: z.array(z.object({
    tunnelId: balancingId, entryHostId: balancingId, deviceGroupId: balancingId,
    rules: z.array(z.object({ id: balancingId, lockedHostId: balancingId.optional() })).min(1).max(120),
    members: z.array(z.object({
      hostId: balancingId, state: z.enum(["eligible", "drain", "maintenance"]).default("drain"),
      weight: z.number().int().min(1).max(100).default(50), priority: z.number().int().min(0).max(100).default(0),
    })).min(2).max(16),
  })).max(8).default([]),
}).superRefine((input, ctx) => {
  const unique = (rows: number[]) => new Set(rows).size === rows.length;
  if (!unique(input.tunnels.map(row => row.tunnelId)) || !unique(input.tunnels.flatMap(row => row.rules.map(rule => rule.id))) ||
    input.tunnels.some(row => !unique(row.members.map(member => member.hostId)) || row.members.some(member => member.hostId === row.entryHostId) ||
      row.rules.some(rule => rule.lockedHostId !== undefined && !row.members.some(member => member.hostId === rule.lockedHostId)))) {
    ctx.addIssue({ code: "custom", message: "Tunnel, rule and exit identities must be unambiguous" });
  }
  if (input.mode === "isolated" && input.tunnels.length === 0) ctx.addIssue({ code: "custom", message: "Select an isolated tunnel" });
});
type ExitExecutionConfig = z.infer<typeof exitExecutionConfig>;

type AgentPolicy = {
  tunnelId: number;
  policy: {
    leaseSeconds: number;
    rules: { id: number; lockExit?: string }[];
    exits: { address: string; limit: number; weight: number; priority: number; upstream?: string }[];
    upstreams: Record<string, number>;
  };
};
let published = new Map<number, AgentPolicy[]>();
let activeTunnels = new Map<number, number[]>();
let publishedAt = 0;
let phase: "off" | "waiting" | "ready" | "error" = "off";
let running = false;
let started = false;
let revision = 0;

export function exitExecutionAvailable() { return process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION === "1"; }

export async function readExitExecutionConfig() {
  const raw = await getSetting(key);
  return exitExecutionConfig.parse(raw ? JSON.parse(raw) : {});
}

export async function saveExitExecutionConfig(config: ExitExecutionConfig) {
  if (config.mode !== "off" && !exitExecutionAvailable()) throw new Error("出口执行仅能在启用隔离开关的主控中配置");
  await setSetting(key, JSON.stringify(config));
  revision++;
  publishedAt = 0;
  phase = config.mode === "off" ? "off" : "waiting";
  if (phase === "off") { published.clear(); activeTunnels.clear(); }
}

export function exitExecutionStatus() {
  return { available: exitExecutionAvailable(), phase, sampledAt: publishedAt || null,
    entries: Array.from(published, ([hostId, policies]) => ({ hostId, policies })) };
}

export function agentExitPolicies(hostId: number) {
  if (phase === "error" || phase === "waiting" || seamlessBackgroundPaused()) return undefined;
  if (phase === "off") return [];
  if (Date.now() - publishedAt > 15_000) return undefined;
  const current = published.get(hostId) ?? [];
  if ((activeTunnels.get(hostId) ?? []).some(id => !current.some(row => row.tunnelId === id))) return undefined;
  return current;
}

const enabled = (value: unknown) => value === true || value === 1 || value === "1";
const isolated = (address: string) => isIPv4(address) && /^(10\.|127\.|192\.168\.|198\.(18|19)\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);

export function executionSlots(resource: CapacityInput | undefined, reserve: number, peak: number, partitions: number) {
  const headroom = resource && remainingCapacity(resource.limits, resource.load, reserve, resource.fixedReserve, resource.totalLimit);
  if (!headroom) return 0;
  return Math.min(100_000, Math.floor(Math.min(headroom.upload, headroom.download, (headroom.total ?? Infinity) / 2) / peak / partitions));
}

export async function runExitExecutionCycle() {
  if (running || !exitExecutionAvailable() || seamlessBackgroundPaused()) return;
  running = true;
  const currentRevision = revision;
  try {
    const config = await readExitExecutionConfig();
    if (revision !== currentRevision) return;
    if (config.mode === "off") { phase = "off"; published.clear(); activeTunnels.clear(); return; }
    const shadow = await readBalancingConfig();
    const hostIds = [...new Set([...config.tunnels.flatMap(tunnel => [tunnel.entryHostId, ...tunnel.members.map(member => member.hostId)]),
      ...shadow.capacity.upstreams.flatMap(group => group.hosts)])];
    const tunnelIds = config.tunnels.map(row => row.tunnelId);
    const ruleIds = config.tunnels.flatMap(row => row.rules.map(rule => rule.id));
    const telemetry = await getBalancingTelemetry(hostIds, tunnelIds, ruleIds);
    const now = Date.now();
    const settings = balancingConfig.parse({ capacity: shadow.capacity, weights: shadow.weights });
    const capacity = buildCapacity(settings, telemetry, now);
    const prepared = new Map<number, AgentPolicy[]>();
    const desired = new Map<number, number[]>();
    // Every configured runtime receives an equal slice, including unavailable runtimes.
    // A delayed controller or retry cannot give two entries the same shared headroom.
    const partitions = config.tunnels.length;
    for (const row of config.tunnels) {
      desired.set(row.entryHostId, [...(desired.get(row.entryHostId) ?? []), row.tunnelId]);
      const platform = telemetry.tunnels.find(tunnel => tunnel.id === row.tunnelId);
      const [tunnel, nodes, group, reports] = await Promise.all([getTunnelById(row.tunnelId), getTunnelExitNodes(row.tunnelId),
        getHostGroupById(row.deviceGroupId), getLatestTunnelLatencySeries([row.tunnelId])]);
      if (!tunnel || !platform?.enabled || platform.mode !== "forwardx" || platform.forwardxVersion !== "v1" ||
        platform.connectionDirection !== "forward" || platform.relays.length > 0 || !platform.balanced ||
        platform.entries.length !== 1 || platform.entries[0] !== row.entryHostId || !group?.isEnabled) continue;
      const endpoints = [{ hostId: Number(tunnel.exitHostId), ip: tunnel.connectHost, port: tunnel.listenPort, series: "primary" },
        ...(nodes as { isEnabled: unknown; hostId: number; connectHost: string | null; listenPort: number }[])
          .filter(node => enabled(node.isEnabled)).map((node, index) => ({ hostId: Number(node.hostId), ip: node.connectHost,
          port: Number(node.listenPort), series: `exit-${index + 2}` }))];
      const configured = endpoints.filter(endpoint => endpoint.ip && isolated(endpoint.ip) && endpoint.port > 0 && endpoint.port <= 65535);
      if (configured.length !== endpoints.length || new Set(configured.map(endpoint => endpoint.hostId)).size !== configured.length ||
        row.members.some(member => !configured.some(endpoint => endpoint.hostId === member.hostId))) continue;
      const ruleRows = row.rules.map(rule => telemetry.rules.find(candidate => candidate.id === rule.id));
      if (ruleRows.some(rule => !rule || !rule.isEnabled || !rule.isRunning || !isolated(rule.target) || rule.forwardType !== "gost" ||
        !["tcp", "both"].includes(rule.protocol) || rule.tunnelIds.length !== 1 || rule.tunnelIds[0] !== row.tunnelId)) continue;
      const policy: AgentPolicy["policy"] = { leaseSeconds: 25, rules: [], exits: [], upstreams: {} };
      for (const endpoint of configured) {
        const member = row.members.find(candidate => candidate.hostId === endpoint.hostId);
        const address = `${endpoint.ip}:${endpoint.port}`;
        const host = telemetry.hosts.find(candidate => candidate.id === endpoint.hostId);
        const assessment = host ? nodeHealth(host, settings.weights, now) : null;
        const probe = reports.get(row.tunnelId)?.find(report => report.seriesKey === endpoint.series);
        const path = pathHealth({ revision: platform.revision, probe }, true, undefined, settings, now);
        const congested = ruleRows.some(rule => rule!.congestion && rule!.observedTCPPeers.some(peer => peer.address === address));
        const upstreams = shadow.capacity.upstreams.filter(group => group.hosts.includes(endpoint.hostId));
        const ready = member?.state === "eligible" && group.hostIds.includes(endpoint.hostId) && isTunnelRuntimeHostReady(row.tunnelId, endpoint.hostId) &&
          assessment && assessment.reasons.length === 0 && assessment.score !== null && !path.reasons.length && !congested && upstreams.length <= 1;
        const upstream = upstreams.length === 1 ? `upstream:${upstreams[0].id}` : undefined;
        if (upstream) policy.upstreams[upstream] = executionSlots(capacity[upstream], shadow.capacity.reservePercent, config.peakMbps, partitions);
        policy.exits.push({ address, limit: ready ? executionSlots(capacity[`node:${endpoint.hostId}`], shadow.capacity.reservePercent, config.peakMbps, partitions) : 0,
          weight: ready ? Math.max(1, Math.round(member.weight * Math.min(assessment.score ?? 0, path.score ?? 0) / 100)) : 1,
          priority: member?.priority ?? 100, upstream });
      }
      policy.rules = row.rules.map(rule => {
        const locked = configured.find(endpoint => endpoint.hostId === rule.lockedHostId);
        return { id: rule.id, lockExit: locked ? `${locked.ip}:${locked.port}` : undefined };
      });
      prepared.set(row.entryHostId, [...(prepared.get(row.entryHostId) ?? []), { tunnelId: row.tunnelId, policy }]);
    }
    if (revision !== currentRevision || seamlessBackgroundPaused()) return;
    activeTunnels = desired;
    published = prepared;
    publishedAt = Date.now();
    phase = "ready";
  } catch {
    if (revision === currentRevision) phase = "error";
  } finally { running = false; }
}

export function startExitExecution() {
  if (started || !exitExecutionAvailable()) return;
  started = true;
  // Wait for the database and Agent readiness to recover before publishing leases.
  phase = "waiting";
  setInterval(() => void runExitExecutionCycle(), 5000).unref();
}
