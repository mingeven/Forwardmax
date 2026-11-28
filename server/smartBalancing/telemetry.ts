import { evaluateMonitoringCapacity, monitoringFreshnessMs } from "../../shared/monitoring";
import type { HealthWeights } from "../../shared/smartBalancing";
import type { getBalancingTelemetry } from "../repositories/monitoringRepository";
import { scoreHealth, type EvidenceSource, type HealthEvidence } from "./health";

export type BalancingTelemetry = Awaited<ReturnType<typeof getBalancingTelemetry>>;
export const probeFreshnessMs = 180_000;

export function evidence(source: EvidenceSource, at: number | null, value: number | null | undefined, maxAgeMs = monitoringFreshnessMs): HealthEvidence {
  return { source, at, value: value ?? null, maxAgeMs };
}

export function nodeHealth(node: BalancingTelemetry["hosts"][number], weights: HealthWeights, now: number) {
  const bandwidth = evaluateMonitoringCapacity(node.config, node.live.rate?.rx ?? null, node.live.rate?.tx ?? null);
  const reasons: string[] = [];
  if (!node.online) reasons.push("offline");
  if (node.config.maintenance) reasons.push("maintenance");
  if (bandwidth.status === "critical") reasons.push("capacity-critical");
  const at = node.system?.recordedAt.getTime() ?? null;
  return scoreHealth({ weights, now, reasons, applicable: ["bandwidth", "cpu", "memory", "stability"], metrics: {
    bandwidth: { ...evidence("nic", node.live.at, bandwidth.peak), status: node.live.status === "stale" ? "stale" : undefined },
    cpu: evidence("agent-host", at, node.system?.cpuUsage, 600_000),
    memory: evidence("agent-host", at, node.system?.memoryUsage, 600_000),
    stability: evidence("availability-history", node.availability?.at ?? null, node.availability?.ratio, 600_000),
  } });
}

export function ruleHealth(rule: BalancingTelemetry["rules"][number], weights: HealthWeights, now: number) {
  const reasons: string[] = [];
  if (rule.status === "offline") reasons.push("offline");
  if (rule.congestion) reasons.push("severe-congestion");
  if (!rule.isEnabled) reasons.push("rule-disabled");
  const runtime = (value: number | null | undefined): HealthEvidence => ({
    ...evidence("rule-runtime", rule.at, value),
    status: ["unsupported", "ambiguous", "stale"].includes(rule.status) ? rule.status as HealthEvidence["status"] : undefined,
  });
  const tcpKnown = rule.clientTCP?.rttMs !== undefined && rule.clientTCP.retransmits !== undefined;
  return scoreHealth({ weights, now, reasons, applicable: ["rtt", "retransmits", "congestion", "connection"], metrics: {
    rtt: runtime(rule.clientTCP?.rttMs),
    retransmits: runtime(rule.clientTCP?.retransmits == null || !rule.intervalMs
      ? null : rule.clientTCP.retransmits * 1000 / rule.intervalMs),
    congestion: runtime(rule.congestion ? 1 : tcpKnown ? 0 : null),
    connection: runtime(rule.currentTCP != null && rule.currentTCP > 0 ? 1 : null),
  } });
}
