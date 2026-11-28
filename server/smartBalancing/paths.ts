import { isIPv4 } from "node:net";
import type { BalancingConfig, CandidatePath } from "../../shared/smartBalancing";
import type { Reservation } from "./capacity";
import { scoreHealth } from "./health";
import { evidence, nodeHealth, probeFreshnessMs, type BalancingTelemetry } from "./telemetry";

type Tunnel = BalancingTelemetry["tunnels"][number];
type Rule = Pick<BalancingTelemetry["rules"][number], "forwardType" | "protocol" | "target" | "isEnabled" |
  "congestion" | "at" | "tunnelIds" | "observedEntry" | "observedTCPPeers" | "source">;
type Stability = { ratio: number; at: number };

export function isExactTunnel(tunnel: Pick<Tunnel, "enabled" | "mode" | "forwardxVersion" | "connectionDirection" | "balanced" | "relays" | "entries" | "exits" | "connectHost"> | undefined, path: CandidatePath) {
  return Boolean(tunnel?.enabled && tunnel.mode === "forwardx" && tunnel.forwardxVersion === "v1" &&
    tunnel.connectionDirection === "forward" && !tunnel.balanced && tunnel.relays.length === 0 &&
    tunnel.entries.length === 1 && tunnel.entries[0] === path.entryHostId &&
    tunnel.exits.length === 1 && tunnel.exits[0] === path.exitHostId &&
    isIPv4(path.exitAddress) && tunnel.connectHost === path.exitAddress);
}

export function tunnelRevision(tunnel: Pick<Tunnel, "revision"> | undefined) {
  const updatedAt = tunnel?.revision;
  return updatedAt instanceof Date ? updatedAt.getTime() : Number(updatedAt) * 1000;
}

export function pathHealth(tunnel: Pick<Tunnel, "revision" | "probe"> | undefined, matches: boolean, stability: Stability | undefined, config: BalancingConfig, now: number) {
  const latest = matches ? tunnel?.probe : undefined;
  const at = latest?.recordedAt.getTime() ?? null;
  const valid = at !== null && at > tunnelRevision(tunnel) && at <= now && now - at <= probeFreshnessMs;
  const reasons = !matches ? ["path-unverified"] : !valid ? ["probe-unavailable"]
    : latest?.isTimeout || latest?.latencyMs == null || latest.latencyMs < 0 ? ["probe-unreachable"] : [];
  const probe = (value: number | null | undefined) => evidence("tunnel-probe",
    at !== null && at > tunnelRevision(tunnel) ? at : null, value, probeFreshnessMs);
  return scoreHealth({
    weights: config.weights, applicable: ["rtt", "connection", "stability"], reasons, now,
    metrics: {
      rtt: probe(latest?.isTimeout ? null : latest?.latencyMs),
      connection: probe(latest && (latest.isTimeout || latest.latencyMs != null) ? (latest.isTimeout ? 0 : 1) : null),
      stability: evidence("probe-history", stability?.at ?? null, stability?.ratio, 86_400_000),
    },
  });
}

export function evaluatePath(path: CandidatePath, rule: Rule, config: BalancingConfig, telemetry: Pick<BalancingTelemetry, "hosts" | "tunnels">,
  now: number, stability?: Stability, requestedProtocol?: "tcp" | "udp") {
  const tunnel = telemetry.tunnels.find(row => row.id === path.tunnelId);
  const matches = isExactTunnel(tunnel, path);
  const health = pathHealth(tunnel, matches, stability, config, now);
  const nodes = [path.entryHostId, path.exitHostId].map(id => telemetry.hosts.find(row => row.id === id));
  const assessments = nodes.map(node => node && nodeHealth(node, config.weights, now));
  const reasons = [...health.reasons, ...assessments.flatMap(row => row?.reasons ?? ["node-unavailable"])];
  const entrance = config.groups.find(group => group.id === path.entryGroupId)?.members.find(row => row.hostId === path.entryHostId);
  const exit = config.groups.find(group => group.id === path.exitGroupId)?.members.find(row => row.hostId === path.exitHostId);
  if (path.excluded || entrance?.excluded || exit?.excluded) reasons.push("excluded");
  const protocol = requestedProtocol ?? rule.protocol;
  const pathSupportsProtocol = protocol === "both" ? path.protocols.includes("tcp") && path.protocols.includes("udp")
    : (protocol === "tcp" || protocol === "udp") && path.protocols.includes(protocol);
  if (rule.forwardType !== "gost" || !pathSupportsProtocol ||
    (requestedProtocol && rule.protocol !== "both" && rule.protocol !== requestedProtocol)) reasons.push("protocol-incompatible");
  if (protocol !== "tcp") reasons.push("udp-reachability-unknown");
  if (!isIPv4(rule.target) || !path.targetAllowlist.includes(rule.target)) reasons.push("target-not-allowed");
  if (!rule.isEnabled) reasons.push("rule-disabled");
  // Rule-side congestion describes its currently observed leg only.
  if (rule.congestion && rule.at !== null && now - rule.at <= 12_000 &&
    rule.tunnelIds.length === 1 && rule.tunnelIds[0] === path.tunnelId && rule.observedEntry === path.entryHostId) reasons.push("severe-congestion");
  const scores = [health.score, ...assessments.map(row => row?.score ?? null)].filter((value): value is number => value !== null);
  const endpointWeight = ((entrance?.weight ?? 50) + (exit?.weight ?? 50)) / 2;
  return {
    id: path.id, health, reasons: [...new Set(reasons)],
    score: scores.length ? Math.round(Math.min(...scores) * 0.9 + endpointWeight * 0.1) : null,
    priority: (entrance?.priority ?? 0) + (exit?.priority ?? 0), backup: !!(entrance?.backup || exit?.backup),
    configured: { entryHostId: path.entryHostId, exitHostId: path.exitHostId, tunnelId: path.tunnelId, exitAddress: path.exitAddress },
    probed: matches && tunnel?.probe ? { at: tunnel.probe.recordedAt.getTime(), source: "tunnel-probe" as const } : null,
    observed: matches && rule.tunnelIds.length === 1 && rule.tunnelIds[0] === path.tunnelId &&
      rule.observedEntry === path.entryHostId && rule.observedTCPPeers.some(peer => peer.address === path.exitAddress + ":" + tunnel?.listenPort)
      ? { entryHostId: path.entryHostId, nextHop: path.exitAddress, source: rule.source, at: rule.at } : null,
  };
}

export function pathDemand(path: CandidatePath, peakMbps: number, config: BalancingConfig): Reservation[] {
  return [path.entryHostId, path.exitHostId].flatMap(id => [
    { resource: "node:" + id, upload: peakMbps, download: peakMbps },
    ...config.capacity.upstreams.filter(upstream => upstream.hosts.includes(id)).map(upstream =>
      ({ resource: "upstream:" + upstream.id, upload: peakMbps, download: peakMbps })),
  ]);
}

export function rankPaths<T extends { id: number; backup: boolean; priority: number; score: number | null; reasons: string[] }>(paths: T[]) {
  return [...paths].sort((a, b) => Number(a.reasons.length > 0) - Number(b.reasons.length > 0) ||
    Number(a.backup) - Number(b.backup) || a.priority - b.priority ||
    (b.score ?? -1) - (a.score ?? -1) || a.id - b.id);
}
