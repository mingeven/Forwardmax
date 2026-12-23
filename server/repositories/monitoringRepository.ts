import { TRPCError } from "@trpc/server";
import { isIPv4 } from "node:net";
import * as db from "../db";
import { queryRaw, executeRaw, insertAndGetId, withDatabaseTransaction } from "../dbRuntime";
import { quoteIdentifier as q } from "../dbCompat";
import { createQueryCache } from "../queryCache";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { trafficAccountingHostIds, shouldAccountForwardRuleTraffic } from "../agentReportRoutes";
import { ProtocolHistory, protocolHistory } from "../monitoringProtocolHistory";
import { monitoringLive } from "../monitoringLive";
import { seamlessBackgroundPaused } from "../seamlessMigrationState";
import { operationsDay } from "../../shared/operations";
import { HOST_NETWORK_SAMPLE_MAX_AGE_MS, hostNetworkSampleAgeMs, hostNetworkSpeed } from "../../shared/hostNetworkSpeed";
import { defaultMonitoringCapacity, evaluateMonitoringCapacity, monitoringCapacitySchema, type MonitoringCapacity, type monitoringBusinessInput } from "../../shared/monitoring";
import type { z } from "zod";

const kernelMonitoredForwardTypes = new Set(["iptables", "nftables", "realm", "socat", "nginx"]);

const metadataCache = createQueryCache(4);
const historyCache = createQueryCache({ maxEntries: 40, maxBytes: 4 * 1024 * 1024, sizeOf: value => Buffer.byteLength(JSON.stringify(value)) });
const bool = (value: unknown) => value === true || value === 1 || value === "1";
const names = (...fields: string[]) => fields.map(q).join(", ");
const positiveIds = (ids: unknown[]) => Array.from(new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0)));
const maxRules = 4096;

type RuleMetadata = {
  id: number; hostId: number; tunnelId: number | null; forwardGroupId: number | null; forwardGroupRuleId: number | null;
  isForwardGroupTemplate: unknown; isEnabled: unknown; isRunning: unknown; name: string; forwardType: string;
  protocol: string; targetIp: string; targetPort: number; monitoringBusinessId: number | null;
  pendingDelete: unknown; runtimeDiagnostic: string | null;
};
type Business = { id: number } & Omit<z.infer<typeof monitoringBusinessInput>, "ruleIds">;
type HostRow = { id: number; name: string; isOnline: boolean; lastHeartbeat: Date | null; agentVersion: string | null; monitoringConfig?: string | null };
type HostGroupRow = { id: number; name: string; hostIds: number[] };
type Tunnel = { id: number; name: string; entryGroupId: number | null; exitGroupId: number | null; entryHostId: number; exitHostId: number; mode: string; rateLimitMbps: number; isEnabled: unknown; connectHost: string | null; createdAt: number | Date; loadBalanceEnabled: unknown; connectionDirection: string; forwardxVersion: string; listenPort: number };

async function inventory() {
  return metadataCache.get("inventory", { ttlMs: 6000 }, async () => {
    const [rawHosts, rawRules, rawTunnels, businesses, groups, groupMembers, hopRows, exitRows, hostGroups] = await Promise.all([
      db.getHosts(),
      queryRaw<RuleMetadata>(`SELECT ${names("id", "hostId", "tunnelId", "forwardGroupId", "forwardGroupRuleId", "isForwardGroupTemplate", "isEnabled", "isRunning", "name", "forwardType", "protocol", "targetIp", "targetPort", "monitoringBusinessId", "pendingDelete", "runtimeDiagnostic")} FROM ${q("forward_rules")} WHERE ${q("pendingDelete")} = FALSE ORDER BY ${q("id")} LIMIT 4097`),
      queryRaw<Tunnel>(`SELECT ${names("id", "name", "entryGroupId", "exitGroupId", "entryHostId", "exitHostId", "mode", "rateLimitMbps", "isEnabled", "connectHost", "createdAt", "loadBalanceEnabled", "connectionDirection", "forwardxVersion", "listenPort")} FROM ${q("tunnels")} ORDER BY ${q("id")} LIMIT 1024`),
      queryRaw<Business>(`SELECT * FROM ${q("monitoring_businesses")} ORDER BY ${q("id")} LIMIT 2048`),
      queryRaw<{ id: number; groupMode: string; isEnabled: unknown }>(`SELECT ${names("id", "groupMode", "isEnabled")} FROM ${q("forward_groups")} LIMIT 4096`),
      queryRaw<{ groupId: number; hostId: number; memberType: string; ruleId: number | null }>(`SELECT ${names("groupId", "hostId", "memberType", "ruleId")} FROM ${q("forward_group_members")} WHERE ${q("isEnabled")} = TRUE LIMIT 8192`),
      queryRaw<{ tunnelId: number; hostId: number }>(`SELECT ${names("tunnelId", "hostId")} FROM ${q("tunnel_hops")} LIMIT 8192`),
      queryRaw<{ tunnelId: number; hostId: number; listenPort: number; connectHost: string | null }>(`SELECT ${names("tunnelId", "hostId", "listenPort", "connectHost")} FROM ${q("tunnel_exit_nodes")} WHERE ${q("isEnabled")} = TRUE LIMIT 8192`),
      db.getHostGroups(),
    ]);
    const hosts = (rawHosts as HostRow[]).slice(0, 1024).map(host => ({
      id: Number(host.id), name: String(host.name), isOnline: host.isOnline, lastHeartbeat: host.lastHeartbeat,
      agentVersion: host.agentVersion, config: readMonitoringCapacity(host.monitoringConfig),
    }));
    // PostgreSQL returns raw BIGSERIAL identities as strings, while configuration and live telemetry use numbers.
    const rules = rawRules.map(rule => ({ ...rule, id: Number(rule.id) }));
    const tunnels = rawTunnels.map(tunnel => ({ ...tunnel, id: Number(tunnel.id) }));
    const configs = new Map(groups.map(group => [Number(group.id), group]));
    const groupHostIds = new Map<number, number[]>();
    for (const { groupId, hostId, memberType } of groupMembers) {
      if (memberType !== "host" || !bool(configs.get(groupId)?.isEnabled)) continue;
      const ids = groupHostIds.get(groupId) ?? [];
      ids.push(hostId);
      groupHostIds.set(groupId, ids);
    }
    const collectTunnelHosts = (rows: typeof hopRows) => {
      const map = new Map<number, number[]>();
      for (const row of rows) {
        const ids = map.get(row.tunnelId) ?? [];
        ids.push(row.hostId);
        map.set(row.tunnelId, ids);
      }
      return map;
    };
    const hops = collectTunnelHosts(hopRows);
    const extraExits = collectTunnelHosts(exitRows);
    const exitPeers = new Map<number, Map<string, Set<number>>>();
    for (const endpoint of [...exitRows, ...tunnels.map(tunnel => ({ tunnelId: tunnel.id, hostId: tunnel.exitHostId,
      listenPort: tunnel.listenPort, connectHost: tunnel.connectHost }))]) {
      if (!endpoint.connectHost || !isIPv4(endpoint.connectHost) || endpoint.listenPort <= 0 || endpoint.hostId <= 0) continue;
      const peers = exitPeers.get(endpoint.tunnelId) ?? new Map<string, Set<number>>();
      const address = `${endpoint.connectHost}:${endpoint.listenPort}`;
      const nodes = peers.get(address) ?? new Set<number>();
      nodes.add(endpoint.hostId);
      peers.set(address, nodes);
      exitPeers.set(endpoint.tunnelId, peers);
    }
    const entries = new Map(tunnels.map(tunnel => [tunnel.id, positiveIds([tunnel.entryHostId, ...(configs.get(Number(tunnel.entryGroupId))?.groupMode === "entry" ? groupHostIds.get(Number(tunnel.entryGroupId)) ?? [] : [])])]));
    const exits = new Map(tunnels.map(tunnel => [tunnel.id, positiveIds([tunnel.exitHostId, ...(extraExits.get(tunnel.id) ?? []), ...(groupHostIds.get(Number(tunnel.exitGroupId)) ?? [])])]));
    const contexts = await db.getForwardRuleTrafficContextsByIds(rules.slice(0, maxRules).map(rule => rule.id));
    const businessRows = businesses.map(business => ({ ...business, id: Number(business.id), enabled: bool(business.enabled) }));
    return {
      hosts, tunnels, rules: rules.slice(0, maxRules), businesses: businessRows, entries, exits, hops, extraExits, exitPeers,
      hiddenRules: new Set(positiveIds(groupMembers.map(member => member.ruleId))),
      contexts: new Map(contexts.map(context => [Number(context.rule.id), context])),
      groups: (hostGroups as HostGroupRow[]).map(group => ({ id: Number(group.id), name: String(group.name), hostIds: group.hostIds as number[] })),
      limited: rules.length > maxRules || rawHosts.length > hosts.length,
    };
  });
}

export function readMonitoringCapacity(raw: string | null | undefined) {
  try { return monitoringCapacitySchema.parse(JSON.parse(raw || "{}")); }
  catch { return defaultMonitoringCapacity; }
}

export function readHostBandwidth(
  hostId: number, config: MonitoringCapacity, isOnline: boolean,
  old?: Parameters<typeof hostNetworkSpeed>[0] & { recordedAt?: Date | string | number | null; networkRecordedAt?: Date | string | number | null },
) {
  const live = monitoringLive.host(hostId, config.interface);
  const previous = !config.interface && !live.perInterface && old ? hostNetworkSpeed(old, null, { isOnline }) : null;
  const oldAt = old?.networkRecordedAt ?? old?.recordedAt;
  const oldAge = old ? hostNetworkSampleAgeMs(old) : null;
  const rx = isOnline ? live.rate?.rx ?? (previous?.in != null ? previous.in * 8 / 1_000_000 : null) : null;
  const tx = isOnline ? live.rate?.tx ?? (previous?.out != null ? previous.out * 8 / 1_000_000 : null) : null;
  return {
    live, isOnline, rx, tx, capacity: evaluateMonitoringCapacity(config, rx, tx),
    status: !isOnline ? "offline" : rx !== null || tx !== null ? "fresh"
      : live.status !== "missing" ? live.status
        : !config.interface && oldAge !== null && oldAge > HOST_NETWORK_SAMPLE_MAX_AGE_MS ? "stale" : "missing",
    at: live.at ?? (!config.interface && oldAt ? new Date(oldAt).getTime() : null),
    interface: live.interface,
    intervalMs: live.rate?.intervalMs ?? null,
    recentPeak: isOnline && live.status === "fresh" && live.points.length
      ? live.points.reduce((peak, point) => ({ rx: Math.max(peak.rx, point.rx), tx: Math.max(peak.tx, point.tx) }), { rx: 0, tx: 0 }) : null,
    source: live.perInterface ? "interface" : previous && (previous.in !== null || previous.out !== null) ? "legacy-nic" : null,
  };
}

export async function getMonitoringCapacity(hostId: number) {
  const host = await db.getHostById(hostId);
  if (!host) throw new TRPCError({ code: "NOT_FOUND" });
  return readMonitoringCapacity(host.monitoringConfig);
}

export async function setMonitoringCapacity(hostId: number, config: MonitoringCapacity) {
  if (!await db.getHostById(hostId)) throw new TRPCError({ code: "NOT_FOUND" });
  await db.updateHost(hostId, { monitoringConfig: JSON.stringify(config) });
  metadataCache.clear();
  return config;
}

const targets = (ids: number[]) => ids.map(() => "?").join(", ");

export async function saveMonitoringBusiness(id: number | undefined, input: z.infer<typeof monitoringBusinessInput>) {
  const { ruleIds, ...business } = input;
  const ids = positiveIds(ruleIds);
  if (ids.length !== ruleIds.length) throw new TRPCError({ code: "BAD_REQUEST", message: "Each logical rule can be listed once" });
  const saved = await withKeyedTaskLock("monitoring-business", () => withDatabaseTransaction(async () => {
    if (id && !(await queryRaw(`SELECT ${q("id")} FROM ${q("monitoring_businesses")} WHERE ${q("id")} = ?`, [id])).length)
      throw new TRPCError({ code: "NOT_FOUND" });
    if (ids.length) {
      const allowed = await db.getForwardRuleTrafficContextsByIds(ids);
      const visible = await queryRaw<{ id: number; monitoringBusinessId: number | null }>(
        `SELECT ${names("id", "monitoringBusinessId")} FROM ${q("forward_rules")}
         WHERE ${q("id")} IN (${targets(ids)}) AND ${q("pendingDelete")} = FALSE
         AND NOT EXISTS (SELECT 1 FROM ${q("forward_group_members")} member WHERE member.${q("ruleId")} = ${q("forward_rules")}.${q("id")})`, ids);
      if (visible.length !== ids.length || allowed.length !== ids.length || allowed.some(item => Number(item.rule.forwardGroupRuleId) > 0))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Only current logical rules can be assigned" });
      if (visible.some(row => row.monitoringBusinessId && Number(row.monitoringBusinessId) !== id))
        throw new TRPCError({ code: "CONFLICT", message: "A rule already belongs to another business" });
    }
    const duplicate = await queryRaw<{ id: number }>(`SELECT ${q("id")} FROM ${q("monitoring_businesses")} WHERE ${q("code")} = ?`, [business.code]);
    if (duplicate.some(row => Number(row.id) !== id)) throw new TRPCError({ code: "CONFLICT", message: "Business code is already in use" });
    const fields = Object.keys(business);
    if (id) {
      await executeRaw(`UPDATE ${q("monitoring_businesses")} SET ${fields.map(field => `${q(field)} = ?`).join(", ")} WHERE ${q("id")} = ?`, [...Object.values(business), id]);
      await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("monitoringBusinessId")} = NULL WHERE ${q("monitoringBusinessId")} = ?`, [id]);
    }
    const businessId = id ?? await insertAndGetId("monitoring_businesses", business);
    if (ids.length) await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("monitoringBusinessId")} = ? WHERE ${q("id")} IN (${targets(ids)})`, [businessId, ...ids]);
    return businessId;
  }));
  metadataCache.clear();
  return saved;
}

type Inventory = Awaited<ReturnType<typeof inventory>>;

function monitoredRules(data: Inventory, online: Set<number>) {
  const children = new Map<number, RuleMetadata[]>();
  for (const rule of data.rules) {
    if (!rule.forwardGroupRuleId) continue;
    const found = children.get(rule.forwardGroupRuleId) ?? [];
    found.push(rule);
    children.set(rule.forwardGroupRuleId, found);
  }
  const hosts = new Map(data.hosts.map(host => [host.id, host]));
  const businesses = new Map(data.businesses.map(business => [business.id, business]));
  return data.rules.filter(rule => !rule.forwardGroupRuleId && !data.hiddenRules.has(rule.id)).map(rule => {
    const instances = bool(rule.isForwardGroupTemplate) ? children.get(rule.id) ?? [] : [rule];
    const candidates = instances.flatMap(instance => {
      const context = data.contexts.get(instance.id);
      if (!context || !bool(instance.isEnabled) || !shouldAccountForwardRuleTraffic(context.rule, context.group)) return [];
      if (instance.tunnelId && !context.tunnel) return [];
      const eligible = trafficAccountingHostIds(context.rule, context.tunnel, new Set(data.entries.get(Number(instance.tunnelId))),
        new Set(data.extraExits.get(Number(instance.tunnelId))));
      return [...eligible].filter(id => id > 0).map(hostId => {
        const native = monitoringLive.rule(hostId, instance.id);
        const usesKernel = kernelMonitoredForwardTypes.has(instance.forwardType);
        const kernel = usesKernel ? monitoringLive.kernelRule(hostId, instance.id) : undefined;
        const sample = kernel && native.status !== "fresh" && native.status !== "baseline"
          ? { ...native, ...kernel, latest: kernel.latest && { ...kernel.latest, tcpPeers: undefined, currentTCP: undefined,
            udpAssociations: undefined, errorsTotal: undefined, clientTCP: undefined, failures: undefined } }
          : native;
        return { hostId, instanceId: instance.id, forwardType: instance.forwardType, sample };
      });
    });
    const unique = [...new Map(candidates.map(row => [`${row.hostId}:${row.instanceId}`, row])).values()];
    const fresh = unique.filter(row => row.sample.rate && online.has(row.hostId));
    const carrying = fresh.filter(row => row.sample.rate!.rx + row.sample.rate!.tx > 0);
    const chosen = carrying.length === 1 ? carrying[0] : carrying.length === 0
      && (fresh.length === 1 && unique.length === 1) ? fresh[0] : null;
    const rate = bool(rule.isEnabled) ? chosen?.sample.rate ?? null : null;
    const tunnelIds = positiveIds([rule.tunnelId, ...instances.map(instance => instance.tunnelId)]);
    const entryIds = positiveIds([ ...instances.map(instance => instance.hostId), ...tunnelIds.flatMap(id => data.entries.get(id) ?? []) ]);
    const exitIds = positiveIds(tunnelIds.flatMap(id => data.exits.get(id) ?? []));
    const relayIds = positiveIds(tunnelIds.flatMap(id => data.hops.get(id) ?? []));
    const at = Math.max(0, ...unique.map(row => row.sample.at ?? 0)) || null;
    const status = !bool(rule.isEnabled) ? "disabled" : rate ? "fresh"
      : carrying.length > 1 ? "ambiguous" : unique.length > 0 && unique.every(row => !online.has(row.hostId)) ? "offline"
      : unique.some(row => row.sample.status === "baseline") ? "baseline" : unique.some(row => row.sample.status === "stale") ? "stale"
      : unique.length > 0 && unique.every(row => !["gost", "guard", "forwardx", "fxp"].includes(row.forwardType)
        && !kernelMonitoredForwardTypes.has(row.forwardType)) ? "unsupported"
      : unique.length > 0 && unique.every(row => {
        const version = hosts.get(row.hostId)?.agentVersion;
        return /^2\.2\.(\d+)$/.test(String(version || "")) && Number(String(version).split(".").at(-1)) < 218;
      }) ? "unsupported" : "missing";
    const latest = rate ? chosen?.sample.latest : null;
    const protocolMismatch = !!latest && (rule.protocol === "tcp" && !!latest.udp
      || rule.protocol === "udp" && !!latest.tcp || rule.protocol === "both" && !!latest.udp !== !!latest.tcp);
    const metered = chosen && hosts.get(chosen.hostId)?.config;
    const capacity = metered && evaluateMonitoringCapacity(metered, null, null);
    const collectionIssue = bool(rule.isRunning) && (status === "stale" || status === "missing" && unique.length === 1
      && online.has(unique[0].hostId) && !!at);
    const missingOnBusyHost = status === "missing" && bool(rule.isRunning) && unique.length === 1 && online.has(unique[0].hostId)
      && (() => {
        const id = unique[0].hostId;
        const nic = monitoringLive.host(id, hosts.get(id)?.config.interface).rate;
        return !!nic && nic.rx + nic.tx >= 1;
      })();
    const observedTCPPeers = carrying.flatMap(row => (row.sample.latest?.tcpPeers ?? [])
      .map(address => ({ hostId: row.hostId, instanceId: row.instanceId, address })));
    const peers = tunnelIds.length === 1 ? data.exitPeers.get(tunnelIds[0]) : undefined;
    const observedExitIds = rate && peers && chosen?.sample.latest?.source === "fxp-entry-v1" ? positiveIds(
      observedTCPPeers.flatMap(peer => {
        const matches = peers.get(peer.address);
        return matches?.size === 1 ? [...matches] : [];
      })) : [];
    return {
      id: rule.id, name: rule.name, forwardType: rule.forwardType, protocol: rule.protocol,
      business: rule.monitoringBusinessId ? businesses.get(rule.monitoringBusinessId) ?? null : null,
      status, at, entryIds, exitIds, relayIds, tunnelIds, target: rule.targetIp, targetPort: rule.targetPort,
      observedEntry: rate && carrying.length === 1 && entryIds.includes(chosen!.hostId) ? chosen!.hostId : null,
      observedExitIds,
      observedInstance: rate ? chosen!.instanceId : null, accountingHostId: rate ? chosen!.hostId : null,
      observedBoundaries: carrying.map(row => ({ hostId: row.hostId, instanceId: row.instanceId, at: row.sample.at })),
      observedTCPPeers,
      accountingCandidates: unique.map(row => ({ hostId: row.hostId, instanceId: row.instanceId })),
      source: rate ? chosen!.sample.latest?.source ?? null : null,
      bytesIn: rate ? chosen!.sample.latest!.rx : null, bytesOut: rate ? chosen!.sample.latest!.tx : null,
      rx: rate?.rx ?? null, tx: rate?.tx ?? null, intervalMs: rate?.intervalMs ?? null,
      drop: rate ? chosen!.sample.drop : null,
      missingOnBusyHost, protocolMismatch, collectionIssue,
      protocolRates: { tcp: rate?.tcp ?? null, udp: rate?.udp ?? null },
      counters: { tcp: rate?.tcp ? latest?.tcp ?? null : null, udp: rate?.udp ? latest?.udp ?? null : null },
      capacityIn: capacity?.rx.capacity ?? null, capacityOut: capacity?.tx.capacity ?? null,
      currentTCP: rate ? chosen?.sample.latest?.currentTCP ?? null : null,
      currentUDP: rate && chosen?.sample.latest?.source !== "gost-native-v1" ? chosen?.sample.latest?.udpAssociations ?? null : null,
      errorsTotal: rate ? chosen?.sample.latest?.errorsTotal ?? null : null,
      failures: rate ? chosen?.sample.latest?.failures ?? null : null,
      clientTCP: rate ? chosen?.sample.latest?.clientTCP ?? null : null,
      isEnabled: bool(rule.isEnabled), isRunning: bool(rule.isRunning),
      diagnostic: rule.runtimeDiagnostic ? String(rule.runtimeDiagnostic).slice(0, 240) : null,
      burst: rate ? chosen!.sample.burst : null,
      warning: rate ? chosen!.sample.warning : null,
      congestion: rate ? chosen!.sample.congestion : null,
      congestionWarning: rate ? chosen!.sample.congestionWarning : null,
      points: rate ? chosen!.sample.points : [],
    };
  });
}

const history = new ProtocolHistory();
let historyRunning = false;

export async function collectProtocolHistory() {
  if (historyRunning || seamlessBackgroundPaused()) return;
  historyRunning = true;
  try {
    const data = await inventory();
    const online = new Set(data.hosts.filter(isHostStatusOnline).map(host => host.id));
    for (const rule of monitoredRules(data, online)) {
      if (!rule.protocolMismatch && rule.status === "fresh") history.observe(rule.id, rule.points);
    }
    await history.flush(Date.now());
  } finally {
    historyRunning = false;
  }
}

let eventFlushRunning = false;
let eventLoopStarted = false;

export async function flushMonitoringDetections() {
  if (eventFlushRunning || seamlessBackgroundPaused()) return;
  const pending = monitoringLive.pending();
  if (!pending.length) return;
  eventFlushRunning = true;
  try {
    const data = await inventory();
    const rules = monitoredRules(data, new Set());
    const accounted = new Map<string, { id: number; businessId: number | null }>();
    for (const rule of rules) {
      if (!rule.isEnabled) continue;
      for (const row of rule.accountingCandidates) {
        accounted.set(`${row.hostId}:${row.instanceId}`, { id: rule.id, businessId: rule.business?.id ?? null });
      }
    }
    await withDatabaseTransaction(async () => {
      for (const [, event] of pending) {
        const rule = accounted.get(`${event.hostId}:${event.instanceId}`);
        if (!rule) continue;
        await insertAndGetId("monitoring_events", {
          businessId: rule.businessId, ruleId: rule.id, hostId: event.hostId, type: event.type,
          details: JSON.stringify({ ...event.details, instanceId: event.instanceId }),
          createdAt: Math.floor(event.at / 1000),
        });
      }
    });
    monitoringLive.acknowledge(pending.map(([id]) => id));
  } finally {
    eventFlushRunning = false;
  }
}

export function startMonitoringBackground() {
  if (eventLoopStarted) return;
  eventLoopStarted = true;
  setInterval(() => {
    void collectProtocolHistory().catch(error => console.warn("[Monitoring] protocol history failed",
      error instanceof Error ? error.message : String(error)));
  }, 10_000).unref();
  setInterval(() => {
    void flushMonitoringDetections().catch(error => console.warn("[Monitoring] event batch failed",
      error instanceof Error ? error.message : String(error)));
  }, 3000).unref();
}

// The worker needs selected telemetry and topology only. Avoid UI history and
// daily accounting queries in the background path.
export async function getBalancingTelemetry(hostIds: number[], tunnelIds: number[], ruleIds: number[]) {
  const data = await inventory();
  const online = new Set(data.hosts.filter(isHostStatusOnline).map(host => host.id));
  const selectedHosts = new Set(hostIds);
  const selectedTunnels = new Set(tunnelIds);
  const selectedRules = new Set(ruleIds);
  const asOf = Math.floor(Date.now() / 1000);
  const beginning = asOf - 3600;
  const [metrics, probes, revisions, availability] = await Promise.all([
    db.getLatestHostMetricRows(hostIds),
    db.getLatestTunnelLatencies(tunnelIds),
    tunnelIds.length ? queryRaw<{ id: number; revision: number }>(
      `SELECT ${q("resourceId")} AS id, MAX(${q("createdAt")}) AS revision FROM ${q("config_audit_events")}
        WHERE ${q("resourceType")} = 'tunnel' AND ${q("action")} IN ('create','update','delete')
          AND ${q("resourceId")} IN (${targets(tunnelIds)})
        GROUP BY ${q("resourceId")}`, tunnelIds) : [],
    hostIds.length ? queryRaw<{ id: number; covered: number; online: number; at: number }>(
      `SELECT host_id AS id, SUM(seconds_in_window) AS covered,
        SUM(CASE WHEN online_sample = 1 THEN seconds_in_window ELSE 0 END) AS online, MAX(observed_end) AS at
      FROM (SELECT ${q("hostId")} AS host_id, ${q("online")} AS online_sample, ${q("endAt")} AS observed_end,
          (CASE WHEN ${q("endAt")} > ? THEN ? ELSE ${q("endAt")} END) -
          (CASE WHEN ${q("startAt")} < ? THEN ? ELSE ${q("startAt")} END) AS seconds_in_window
        FROM ${q("host_availability_intervals")} WHERE ${q("endAt")} > ? AND ${q("startAt")} < ?
          AND ${q("hostId")} IN (${targets(hostIds)})) bounded
      WHERE seconds_in_window > 0 GROUP BY host_id`,
      [asOf, asOf, beginning, beginning, beginning, asOf, ...hostIds]) : [],
  ]);
  const byHost = new Map(metrics.flatMap(row => row ? [[Number(row.hostId), row] as const] : []));
  const byRevision = new Map(revisions.map(row => [Number(row.id), Number(row.revision)]));
  const byAvailability = new Map(availability.filter(row => Number(row.covered) >= 60 && Number(row.online) <= Number(row.covered))
    .map(row => [Number(row.id), { ratio: Number(row.online) / Number(row.covered), at: Number(row.at) * 1000 }]));
  return {
    hosts: data.hosts.filter(host => selectedHosts.has(host.id)).map(host => ({
      ...host, online: online.has(host.id), live: monitoringLive.host(host.id, host.config.interface), system: byHost.get(host.id), availability: byAvailability.get(host.id),
    })),
    tunnels: data.tunnels.filter(tunnel => selectedTunnels.has(tunnel.id)).map(tunnel => ({
      ...tunnel, revision: byRevision.get(tunnel.id) ?? tunnel.createdAt, enabled: bool(tunnel.isEnabled), balanced: bool(tunnel.loadBalanceEnabled),
      entries: data.entries.get(tunnel.id) ?? [], exits: data.exits.get(tunnel.id) ?? [],
      relays: data.hops.get(tunnel.id) ?? [], probe: probes.get(tunnel.id),
    })),
    rules: monitoredRules({ ...data, rules: data.rules.filter(rule => selectedRules.has(rule.id) ||
      (rule.forwardGroupRuleId !== null && selectedRules.has(rule.forwardGroupRuleId))) }, online)
      .filter(rule => selectedRules.has(rule.id)),
  };
}

export async function getMonitoringSnapshot(view: "overview" | "hosts" | "rules" | "links" | "events", focus?: { hostId?: number; ruleId?: number; businessId?: number; linkId?: number }) {
  const data = await inventory();
  const detailedHost = view === "hosts" && focus?.hostId && !data.hosts.some(host => host.id === focus.hostId)
    ? await db.getHostById(focus.hostId) : undefined;
  const inventoryHosts = detailedHost ? [...data.hosts, {
    id: Number(detailedHost.id), name: String(detailedHost.name), isOnline: detailedHost.isOnline,
    lastHeartbeat: detailedHost.lastHeartbeat, agentVersion: detailedHost.agentVersion,
    config: readMonitoringCapacity(detailedHost.monitoringConfig),
  }] : data.hosts;
  const online = new Set(inventoryHosts.filter(isHostStatusOnline).map(host => host.id));
  const rules = monitoredRules(data, online);
  const affectedRules = rules.filter(rule => (!focus?.hostId || [ ...rule.entryIds, ...rule.exitIds, ...rule.relayIds ].includes(focus.hostId))
    && (!focus?.linkId || rule.tunnelIds.includes(focus.linkId))
    && (!focus?.businessId || rule.business?.id === focus.businessId) && (!focus?.ruleId || focus.ruleId === rule.id));
  const active = rules.filter(rule => rule.rx !== null && rule.rx + (rule.tx ?? 0) > 0);
  const scopedActive = affectedRules.filter(rule => rule.rx !== null && rule.rx + (rule.tx ?? 0) > 0);
  const measured = affectedRules.filter(rule => rule.status === "fresh");
  const counts = new Map<number, { rules: Set<number>; businesses: Set<number> }>();
  for (const rule of active) {
    if (!rule.observedEntry) continue;
    const row = counts.get(rule.observedEntry) ?? { rules: new Set(), businesses: new Set() };
    row.rules.add(rule.id);
    if (rule.business) row.businesses.add(rule.business.id);
    counts.set(rule.observedEntry, row);
  }
  const hostDetails = view === "hosts" || view === "overview";
  const persisted = hostDetails ? await metadataCache.get(focus?.hostId ? `host-rate:${focus.hostId}` : "host-rate", { ttlMs: 12_000 },
    () => db.getLatestHostMetricRows(focus?.hostId ? [focus.hostId] : data.hosts.slice(0, 256).map(host => host.id))) : [];
  const metrics = new Map(persisted.flatMap(metric => metric ? [[Number(metric.hostId), metric] as const] : []));
  const hosts = inventoryHosts.map(host => {
    const network = readHostBandwidth(host.id, host.config, online.has(host.id), metrics.get(host.id));
    const { live, isOnline, ...bandwidth } = network;
    return {
      id: host.id, name: host.name, online: isOnline, version: host.agentVersion, config: host.config, ...bandwidth,
      bytesIn: isOnline ? live.latest?.rx ?? null : null, bytesOut: isOnline ? live.latest?.tx ?? null : null,
      drops: isOnline ? live.latest?.drops ?? null : null, errors: isOnline ? live.latest?.errors ?? null : null,
      tcp: isOnline ? live.tcp : null,
      publicNic: host.config.publicInterface && isOnline ? monitoringLive.host(host.id, host.config.publicInterface).rate : null,
      privateNic: host.config.privateInterface && isOnline ? monitoringLive.host(host.id, host.config.privateInterface).rate : null,
      points: focus?.hostId === host.id ? live.points : [],
      activeRules: counts.get(host.id)?.rules.size ?? 0, activeBusinesses: counts.get(host.id)?.businesses.size ?? 0,
    };
  });
  const links = view === "links" || view === "rules" ? data.tunnels.map(tunnel => ({
    id: tunnel.id, name: tunnel.name, mode: tunnel.mode, enabled: bool(tunnel.isEnabled), configuredLimit: tunnel.rateLimitMbps || null,
    entryIds: data.entries.get(tunnel.id) ?? [], exitIds: data.exits.get(tunnel.id) ?? [], relayIds: data.hops.get(tunnel.id) ?? [],
  })) : [];
  const probes = view === "links" && links.length
    ? await metadataCache.get("link-probes", { ttlMs: 12_000 }, async () => Array.from((await db.getLatestTunnelLatencies(links.slice(0, 256).map(link => link.id))).entries())) : [];
  const byLink = new Map(probes);
  const today = new Map<number, number>();
  if (view === "rules") {
    const since = new Date(operationsDay(Date.now() / 1000) * 1000);
    const usage = await metadataCache.get(`usage:${since.getTime()}`, { ttlMs: 30_000 },
      () => db.getTrafficSummaryByRule({ since, includeLatency: false }));
    for (const row of usage) today.set(row.ruleId, (today.get(row.ruleId) ?? 0) + row.bytesIn + row.bytesOut);
  }
  return {
    at: Date.now(),
    limited: data.limited,
    totals: {
      upload: measured.length ? measured.reduce((sum, row) => sum + row.rx!, 0) : null,
      download: measured.length ? measured.reduce((sum, row) => sum + row.tx!, 0) : null,
      measured: measured.length, enabled: affectedRules.filter(rule => rule.isEnabled).length,
      active: scopedActive.length, businesses: new Set(scopedActive.flatMap(rule => rule.business ? [rule.business.id] : [])).size,
      bursts: affectedRules.filter(rule => rule.burst || rule.warning).length,
      problems: affectedRules.filter(rule => rule.isEnabled && (rule.diagnostic || rule.drop || rule.protocolMismatch || rule.collectionIssue || rule.missingOnBusyHost || rule.congestion || rule.congestionWarning)).length,
      hosts: hosts.length, online: online.size, capacityUnknown: hosts.filter(host => host.capacity.rx.capacity === null || host.capacity.tx.capacity === null).length,
      overloaded: hosts.filter(host => host.capacity.status === "critical" || host.capacity.status === "warning").length,
    },
    hosts: hostDetails ? hosts : hosts.map(({ id, name }) => ({ id, name })),
    overviewHosts: view === "overview" ? hosts.filter(host => host.capacity.peak !== null)
      .sort((a, b) => b.capacity.peak! - a.capacity.peak!).slice(0, 5) : [],
    rules: view === "rules" || view === "events" ? (view === "events" ? affectedRules.filter(rule => rule.burst || rule.warning || rule.congestion || rule.congestionWarning || rule.diagnostic || rule.drop || rule.protocolMismatch || rule.collectionIssue || rule.missingOnBusyHost) : affectedRules)
      .map(rule => ({ ...rule, points: focus?.ruleId === rule.id || focus?.businessId ? rule.points : rule.points.slice(-6), todayBytes: today.get(rule.id) ?? null })) : [],
    businesses: view === "rules" ? data.businesses : [],
    groups: view === "hosts" ? data.groups : [],
    links: links.map(link => {
      const probe = byLink.get(link.id);
      return { ...link, probe: probe ? {
        latencyMs: probe.latencyMs, timeout: probe.isTimeout, at: probe.recordedAt,
        sent: "probeCount" in probe ? Number(probe.probeCount) : 0, received: "probeSuccesses" in probe ? Number(probe.probeSuccesses) : 0,
        stale: Date.now() - probe.recordedAt.getTime() > 180_000,
      } : null };
    }),
  };
}

export async function getMonitoringHistory(ruleId: number, rangeHours: number) {
  if (!await db.getForwardRuleById(ruleId)) throw new TRPCError({ code: "NOT_FOUND" });
  const bucketMinutes = rangeHours <= 1 ? 1 : 30;
  return historyCache.get(`rule:${ruleId}:${rangeHours}`, { ttlMs: 30_000 }, async () => {
    const now = Date.now();
    const [protocols, rows, day] = await Promise.all([
      protocolHistory(ruleId, now - rangeHours * 3_600_000),
      db.getTrafficSeriesByRule(ruleId, { bucketMinutes, since: new Date(now - rangeHours * 3_600_000) }),
      db.getTrafficSummaryByRule({ ruleIds: [ruleId], since: new Date(now - 24 * 3_600_000), includeLatency: false }),
    ]);
    // The current bucket is incomplete and cannot use the full bucket denominator.
    return {
      protocols, bucketMinutes, rows: rows.filter(row => row.bucket.getTime() + bucketMinutes * 60_000 <= now),
      dailyBytes: day.length ? day.reduce((sum, row) => sum + row.bytesIn + row.bytesOut, 0) : null,
    };
  });
}

export async function getMonitoringLinkHistory(linkId: number) {
  if (!await db.getTunnelById(linkId)) throw new TRPCError({ code: "NOT_FOUND" });
  return historyCache.get(`link:${linkId}`, { ttlMs: 30_000 }, async () => {
    const rows = await db.getTunnelLatencySeries(linkId, { since: new Date(Date.now() - 86_400_000), limit: 400 });
    const values = rows.filter(row => row.seriesKey === "total" && !row.isTimeout && row.latencyMs !== null);
    const rtts = values.map(row => row.latencyMs!).sort((a, b) => a - b);
    let difference = 0;
    for (let i = 1; i < values.length; i++) difference += Math.abs(values[i].latencyMs! - values[i - 1].latencyMs!);
    return { count: rtts.length, p95: rtts.length ? rtts[Math.ceil(rtts.length * 0.95) - 1] : null,
      meanVariation: values.length >= 2 ? difference / (values.length - 1) : null,
      rows: values.map(row => ({ at: row.recordedAt, rtt: row.latencyMs })) };
  });
}

async function readMonitoringEvents(limit: number, offset: number) {
  const since = Math.floor(Date.now() / 1000) - 30 * 86_400;
  return queryRaw<{ id: number; businessId: number | null; ruleId: number | null; hostId: number | null; type: string; details: string | null; createdAt: number }>(
    `SELECT ${names("id", "businessId", "ruleId", "hostId", "type", "details", "createdAt")} FROM ${q("monitoring_events")}
     WHERE ${q("createdAt")} >= ? ORDER BY ${q("id")} DESC LIMIT ? OFFSET ?`, [since, limit, offset]);
}

export async function listMonitoringEvents(page: number) {
  const rows = await readMonitoringEvents(21, page * 20);
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}

export async function exportMonitoringEvents() {
  const limit = 2000;
  const rows = await readMonitoringEvents(limit + 1, 0);
  return { exportedAt: new Date().toISOString(), retentionDays: 30, truncated: rows.length > limit, rows: rows.slice(0, limit) };
}

export async function markMonitoringBusiness(businessId: number, type: string) {
  const exists = await queryRaw(`SELECT ${q("id")} FROM ${q("monitoring_businesses")} WHERE ${q("id")} = ?`, [businessId]);
  if (!exists.length) throw new TRPCError({ code: "NOT_FOUND" });
  return insertAndGetId("monitoring_events", { businessId, type });
}
