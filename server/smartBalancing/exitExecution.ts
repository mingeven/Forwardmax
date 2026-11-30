import { isIPv4 } from "node:net";
import { z } from "zod";
import { balancingConfig, balancingId } from "../../shared/smartBalancing";
import { getTunnelById, getTunnelExitNodes } from "../repositories/tunnelRepository";
import { getHostGroupById } from "../repositories/hostGroupRepository";
import { getLatestTunnelLatencySeries } from "../repositories/metricsRepository";
import { getBalancingTelemetry } from "../repositories/monitoringRepository";
import { getSetting, setSetting } from "../repositories/settingsRepository";
import { getTunnelRuntimeHostStatus, isTunnelRuntimeHostReady } from "../tunnelRuntimeStatus";
import { seamlessBackgroundPaused } from "../seamlessMigrationState";
import { buildCapacity, type CapacityInput } from "./decisions";
import { remainingCapacity } from "./capacity";
import { pathHealth } from "./paths";
import { nodeHealth } from "./telemetry";
import { readBalancingConfig } from "./service";
import { exitResilienceAvailable, exitResilienceSettings, readExitResilience, recordExitResilience } from "./exitResilience";
import { recordConfigAuditEvent } from "../configAudit";
import { exitAuthorizationId, exitExecutionProfile, productionExitAuthorization, publicExitIPv4 } from "./exitAuthorization";

const key = "exit-execution:v1:config";
export const exitExecutionConfig = z.object({
  mode: z.enum(["off", "isolated", "production"]).default("off"),
  authorizationId: exitAuthorizationId.optional(),
  peakMbps: z.number().finite().positive().max(10_000).default(12),
  resilience: exitResilienceSettings.optional(),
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
  if (input.mode !== "off" && input.tunnels.length === 0) ctx.addIssue({ code: "custom", message: "Select a managed tunnel" });
  if (input.mode === "production" && (!input.authorizationId || !input.resilience)) {
    ctx.addIssue({ code: "custom", message: "Production requires an authorization ID and resilience settings" });
  }
});
type ExitExecutionConfig = z.infer<typeof exitExecutionConfig>;

type AgentPolicy = {
  tunnelId: number;
  policy: {
    leaseSeconds: number;
    authorizationId?: string;
    rules: { id: number; lockExit?: string }[];
    exits: { address: string; limit: number; weight: number; priority: number; upstream?: string }[];
    upstreams: Record<string, number>;
    resilience?: z.infer<typeof exitResilienceSettings> & { revision: number };
  };
};
let published = new Map<number, AgentPolicy[]>();
let activeTunnels = new Map<number, number[]>();
let publishedAt = 0;
let phase: "off" | "waiting" | "ready" | "error" = "off";
let running = false;
let started = false;
let revision = 0;
let policySequence = 0;
type Incident = { type: string; since: number; entryId: number; tunnelId: number; hostId?: number; ruleIds: number[] };
let incidents: Incident[] = [];
let incidentFirstSeen = new Map<string, number>();
let observedRuleExits = new Map<number, { ruleId: number; hostIds: number[] }[]>();

export function exitExecutionAvailable() { return exitExecutionProfile() !== null; }

export async function readExitExecutionConfig() {
  const raw = await getSetting(key);
  return exitExecutionConfig.parse(raw ? JSON.parse(raw) : {});
}

export async function saveExitExecutionConfig(config: ExitExecutionConfig) {
  if (config.mode !== "off" && config.mode !== exitExecutionProfile()) throw new Error("当前主控未授权该出口执行模式");
  if (config.mode !== "off" && config.resilience && !exitResilienceAvailable()) throw new Error("需要启用出口容灾");
  if (config.mode === "production" && !authorizedTunnels(config)) throw new Error("隧道、规则或节点超出生产授权");
  const previous = await readExitExecutionConfig();
  if (previous.mode !== "off" && config.mode !== "off" &&
    (previous.mode !== config.mode || (previous.resilience && !config.resilience) || previous.authorizationId !== config.authorizationId)) {
    throw new Error("请先关闭出口执行并确认入口已清除容灾策略");
  }
  await setSetting(key, JSON.stringify(config));
  revision++;
  publishedAt = 0;
  phase = config.mode === "off" ? "off" : "waiting";
  if (phase === "off") { published.clear(); activeTunnels.clear(); incidents = []; incidentFirstSeen.clear(); observedRuleExits.clear(); }
  const audited = new Map([...previous.tunnels, ...config.tunnels].map(row => [row.tunnelId, row.entryHostId]));
  if (previous.resilience || config.resilience) {
    await Promise.all([...audited].map(([id, hostId]) => recordConfigAuditEvent({ resourceType: "runtime", resourceId: id, hostId,
      action: "update", source: "exit-resilience", before: previous, after: config })));
  }
}

export function exitExecutionStatus() {
  return { available: exitExecutionAvailable(), profile: exitExecutionProfile(), phase, sampledAt: publishedAt || null,
    entries: Array.from(published, ([hostId, policies]) => ({ hostId, policies })) };
}

export function agentExitPolicies(hostId: number, supportsResilience = false, profile: "isolated" | "production" = "isolated") {
  const currentProfile = exitExecutionProfile();
  if (profile === "production" && (currentProfile !== profile || !supportsResilience)) return undefined;
  if (profile === "isolated" && currentProfile === "production") return undefined;
  if (phase === "error" || phase === "waiting" || seamlessBackgroundPaused()) return undefined;
  if (phase === "off") return [];
  if (Date.now() - publishedAt > 15_000) return undefined;
  const current = published.get(hostId) ?? [];
  if (!supportsResilience && current.some(row => row.policy.resilience)) return undefined;
  if ((activeTunnels.get(hostId) ?? []).some(id => !current.some(row => row.tunnelId === id))) return undefined;
  return current;
}

export function recordAgentExitResilience(hostId: number, payload: unknown) {
  recordExitResilience(hostId, payload, activeTunnels.get(hostId) ?? []);
}

export async function exitIncidents() {
  const now = Date.now();
  const config = await readExitExecutionConfig();
  if (!exitResilienceAvailable() || !config.resilience || config.mode === "off" || config.mode !== exitExecutionProfile()) return { available: exitResilienceAvailable(), incidents: [], entries: [] };
  return { available: true, incidents, entries: config.tunnels.map(row => ({ entryId: row.entryHostId, tunnelId: row.tunnelId,
    ruleIds: row.rules.map(rule => rule.id), report: readExitResilience(row.entryHostId, row.tunnelId, now),
    exits: published.get(row.entryHostId)?.find(entry => entry.tunnelId === row.tunnelId)?.policy.exits ?? [],
    observed: now - publishedAt <= 15_000 ? observedRuleExits.get(row.tunnelId) ?? [] : [],
  })) };
}

const enabled = (value: unknown) => value === true || value === 1 || value === "1";
const isolated = (address: string) => isIPv4(address) && /^(10\.|127\.|192\.168\.|198\.(18|19)\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);

function authorizedTunnels(config: ExitExecutionConfig) {
  const grant = productionExitAuthorization();
  if (!grant || grant.authorizationId !== config.authorizationId) return null;
  const scopes = new Map(grant.tunnels.map(row => [row.tunnelId, row]));
  return config.tunnels.every(row => {
    const scope = scopes.get(row.tunnelId);
    return scope && scope.entryHostId === row.entryHostId && scope.deviceGroupId === row.deviceGroupId &&
      row.members.every(member => scope.exits.some(exit => exit.hostId === member.hostId)) &&
      row.rules.every(rule => scope.rules.some(allowed => rule.id === allowed.id));
  }) ? scopes : null;
}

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
    const production = config.mode === "production";
    const authorization = production ? authorizedTunnels(config) : null;
    if (config.mode !== exitExecutionProfile() || (config.resilience && !exitResilienceAvailable()) ||
      (production && !authorization)) { phase = "error"; return; }
    const allowedAddress = production ? publicExitIPv4 : isolated;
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
    const observedIncidents: Incident[] = [];
    const incidentTimes = new Map<string, number>();
    const observedPaths = new Map<number, { ruleId: number; hostIds: number[] }[]>();
    const leaseSequence = policySequence = Math.max(now, policySequence + 1);
    // Every configured runtime receives an equal slice, including unavailable runtimes.
    // A delayed controller or retry cannot give two entries the same shared headroom.
    const partitions = config.tunnels.length;
    for (const row of config.tunnels) {
      const observe = (type: string, hostId?: number, ruleIds = row.rules.map(rule => rule.id)) => {
        if (!config.resilience) return;
        const key = [type, row.tunnelId, hostId, ...ruleIds].join(":");
        const since = incidentFirstSeen.get(key) ?? now;
        incidentTimes.set(key, since);
        observedIncidents.push({ type, hostId, since, ruleIds, entryId: row.entryHostId, tunnelId: row.tunnelId });
      };
      if (telemetry.hosts.find(host => host.id === row.entryHostId)?.online === false) observe("entry-control-unreachable", row.entryHostId);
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
      const scope = authorization?.get(row.tunnelId);
      const configured = endpoints.filter(endpoint => endpoint.ip && allowedAddress(endpoint.ip) &&
        Number.isInteger(endpoint.port) && endpoint.port > 0 && endpoint.port <= 65535 &&
        (!scope || scope.exits.some(exit => exit.hostId === endpoint.hostId && exit.endpoint === `${endpoint.ip}:${endpoint.port}`)));
      if (configured.length !== endpoints.length || new Set(configured.map(endpoint => endpoint.hostId)).size !== configured.length ||
        row.members.some(member => !configured.some(endpoint => endpoint.hostId === member.hostId))) continue;
      const ruleRows = row.rules.map(rule => telemetry.rules.find(candidate => candidate.id === rule.id));
      if (config.resilience) observedPaths.set(row.tunnelId, ruleRows.flatMap(rule => rule?.observedExitIds.length && rule.observedEntry === row.entryHostId
        ? [{ ruleId: rule.id, hostIds: rule.observedExitIds }] : []));
      for (const rule of ruleRows) {
        if (!rule) continue;
        if (rule.isEnabled && !rule.isRunning) observe("rule-runtime-unavailable", row.entryHostId, [rule.id]);
        if (rule.congestion) observe("severe-congestion", undefined, [rule.id]);
        else if (rule.burst) observe("business-surge", undefined, [rule.id]);
      }
      if (ruleRows.some(rule => !rule || !rule.isEnabled || !rule.isRunning || !allowedAddress(rule.target) ||
        (scope && !scope.rules.some(allowed => allowed.id === rule.id && allowed.target === `${rule.target}:${rule.targetPort}`)) || rule.forwardType !== "gost" ||
        !["tcp", "both"].includes(rule.protocol) || rule.tunnelIds.length !== 1 || rule.tunnelIds[0] !== row.tunnelId)) continue;
      const policy: AgentPolicy["policy"] = { leaseSeconds: 25, rules: [], exits: [], upstreams: {},
        ...(production ? { authorizationId: config.authorizationId } : {}),
        ...(config.resilience ? { resilience: { ...config.resilience, revision: leaseSequence } } : {}) };
      const localReport = config.resilience ? readExitResilience(row.entryHostId, row.tunnelId, now) : null;
      const unreachable = new Set(localReport?.stale ? [] : localReport?.endpoints.filter(exit => exit.state === "quarantined").map(exit => exit.address));
      const affectedUpstreams = new Map<number, number>();
      for (const endpoint of configured) {
        const member = row.members.find(candidate => candidate.hostId === endpoint.hostId);
        const address = `${endpoint.ip}:${endpoint.port}`;
        const host = telemetry.hosts.find(candidate => candidate.id === endpoint.hostId);
        const assessment = host ? nodeHealth(host, settings.weights, now) : null;
        const probe = reports.get(row.tunnelId)?.find(report => report.seriesKey === endpoint.series);
        const path = pathHealth({ revision: platform.revision, probe }, true, undefined, settings, now);
        const congested = ruleRows.some(rule => rule!.congestion && rule!.observedTCPPeers.some(peer => peer.address === address));
        const upstreams = shadow.capacity.upstreams.filter(group => group.hosts.includes(endpoint.hostId));
        if (host?.online === false) observe("exit-control-unreachable", endpoint.hostId);
        else if (host && member?.state === "eligible" && !isTunnelRuntimeHostReady(row.tunnelId, endpoint.hostId)) {
          observe(getTunnelRuntimeHostStatus(row.tunnelId, endpoint.hostId) === false ? "exit-runtime-reported-down" : "exit-runtime-unconfirmed", endpoint.hostId);
        }
        if (unreachable.has(address)) {
          observe(host?.online === false ? "exit-control-and-data-unreachable" : "exit-data-unreachable", endpoint.hostId);
          for (const upstream of upstreams) affectedUpstreams.set(upstream.id, (affectedUpstreams.get(upstream.id) ?? 0) + 1);
        }
        const ready = member?.state === "eligible" && group.hostIds.includes(endpoint.hostId) && isTunnelRuntimeHostReady(row.tunnelId, endpoint.hostId) &&
          assessment && assessment.reasons.length === 0 && assessment.score !== null && !path.reasons.length && !congested && upstreams.length <= 1;
        const upstream = upstreams.length === 1 ? `upstream:${upstreams[0].id}` : undefined;
        if (upstream) policy.upstreams[upstream] = executionSlots(capacity[upstream], shadow.capacity.reservePercent, config.peakMbps, partitions);
        policy.exits.push({ address, limit: ready ? executionSlots(capacity[`node:${endpoint.hostId}`], shadow.capacity.reservePercent, config.peakMbps, partitions) : 0,
          weight: ready ? Math.max(1, Math.round(member.weight * Math.min(assessment.score ?? 0, path.score ?? 0) / 100)) : 1,
          priority: member?.priority ?? 100, upstream });
      }
      if ([...affectedUpstreams.values()].some(count => count > 1)) observe("shared-upstream-suspected");
      policy.rules = row.rules.map(rule => {
        const locked = configured.find(endpoint => endpoint.hostId === rule.lockedHostId);
        return { id: rule.id, lockExit: locked ? `${locked.ip}:${locked.port}` : undefined };
      });
      prepared.set(row.entryHostId, [...(prepared.get(row.entryHostId) ?? []), { tunnelId: row.tunnelId, policy }]);
    }
    if (revision !== currentRevision || seamlessBackgroundPaused()) return;
    activeTunnels = desired;
    published = prepared;
    incidents = observedIncidents;
    incidentFirstSeen = incidentTimes;
    observedRuleExits = observedPaths;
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
