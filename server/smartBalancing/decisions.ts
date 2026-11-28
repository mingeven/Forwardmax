import type { BalancingConfig } from "../../shared/smartBalancing";
import { CapacityLedger, estimateLoad, nodeLimits, remainingCapacity, type DirectionalMbps, type Reservation } from "./capacity";
import { evaluatePath, pathDemand, rankPaths } from "./paths";
import { nodeHealth, ruleHealth, type BalancingTelemetry } from "./telemetry";

export type CapacityInput = {
  limits: DirectionalMbps | null; load: DirectionalMbps | null; fixedReserve: number; totalLimit: number | null;
};
export type DecisionInput = {
  ruleId: number; normalMbps: number; peakMbps: number; pinnedPathId: number | null; observed: number | null; preferred?: number | null;
  recommendProtocol?: "tcp" | "udp";
  candidates: Array<{
    id: number; score: number | null; confidence: number; priority: number; backup: boolean; reasons: string[];
    resources: string[]; sampleAt?: number;
  }>;
};

export function buildCapacity(config: BalancingConfig, telemetry: BalancingTelemetry, now: number) {
  const loads = new Map<number, DirectionalMbps>();
  for (const node of telemetry.hosts) {
    const rate = node.online && node.live.rate;
    if (!rate || rate.at > now || now - rate.at > 12_000) continue;
    const sample = (point: typeof rate) => ({ at: point.at, upload: point.rx, download: point.tx });
    loads.set(node.id, estimateLoad(node.live.points.map(sample), sample(rate)));
  }
  const resources: Record<string, CapacityInput> = Object.fromEntries(telemetry.hosts.map(node => ["node:" + node.id, {
    limits: nodeLimits(node.config), load: loads.get(node.id) ?? null,
    fixedReserve: node.config.reserve, totalLimit: node.config.limitTotal,
  }]));
  for (const group of config.capacity.upstreams) {
    const members = group.hosts.map(id => loads.get(id));
    const load = members.every(value => value !== undefined) ? members.reduce<DirectionalMbps>((sum, value) => ({
      upload: sum.upload + value!.upload, download: sum.download + value!.download,
    }), { upload: 0, download: 0 }) : null;
    resources["upstream:" + group.id] = {
      limits: { upload: group.uploadMbps, download: group.downloadMbps }, load, fixedReserve: 0, totalLimit: null,
    };
  }
  return resources;
}

export function prepareDecisions(config: BalancingConfig, telemetry: BalancingTelemetry, now: number,
  stability: Map<number, { ratio: number; at: number }>) {
  const paths = new Map(config.paths.map(path => [path.id, path]));
  const rules = new Map(telemetry.rules.map(rule => [rule.id, rule]));
  const hostSamples = new Map(telemetry.hosts.map(host => [host.id, host.live.rate?.at]));
  const excluded = new Set(config.groups.flatMap(group => group.members.filter(node => node.excluded).map(node => node.hostId)));
  const assessments = telemetry.rules.map(rule => ({ id: rule.id, name: rule.name, ...ruleHealth(rule, config.weights, now) }));
  const observations: Array<{ ruleId: number; candidate: ReturnType<typeof evaluatePath> }> = [];
  const decisions: DecisionInput[] = config.rules.map(policy => {
    const rule = rules.get(policy.ruleId);
    const observedPaths: number[] = [];
    const candidates = policy.pathIds.map(id => {
      const path = paths.get(id)!;
      const evaluated = rule && evaluatePath(path, rule, config, telemetry, now, stability.get(path.tunnelId), policy.recommendProtocol);
      if (evaluated) {
        observations.push({ ruleId: rule!.id, candidate: evaluated });
        if (evaluated.observed) observedPaths.push(id);
      }
      const reasons = [...(evaluated?.reasons ?? ["rule-unavailable"])];
      if (policy.pinnedPathId !== null && policy.pinnedPathId !== id) reasons.push("pinned-to-other-path");
      if (excluded.has(path.entryHostId) || excluded.has(path.exitHostId)) reasons.push("excluded");
      return {
        id, score: evaluated?.score ?? null, confidence: evaluated?.health.confidence ?? 0,
        priority: evaluated?.priority ?? 0, backup: evaluated?.backup ?? false, reasons: [...new Set(reasons)],
        resources: pathDemand(path, 1, config).map(row => row.resource),
        sampleAt: Math.min(hostSamples.get(path.entryHostId) ?? 0, hostSamples.get(path.exitHostId) ?? 0),
      };
    });
    return { ruleId: policy.ruleId, ...policy.demand, pinnedPathId: policy.pinnedPathId, recommendProtocol: policy.recommendProtocol,
      observed: observedPaths.length === 1 ? observedPaths[0] : null, candidates };
  });
  return {
    nodes: telemetry.hosts.map(host => ({ id: host.id, name: host.name, ...nodeHealth(host, config.weights, now) })),
    assessments, observations, decisions,
  };
}

export function simulateDecisions(inputs: DecisionInput[], resources: Record<string, CapacityInput>,
  reservePercent: number, peakOverride?: number, minimumScore = 0) {
  const capacity = Object.fromEntries(Object.entries(resources).map(([id, row]) =>
    [id, remainingCapacity(row.limits, row.load, reservePercent, row.fixedReserve, row.totalLimit)]));
  const ledger = new CapacityLedger(Object.entries(capacity));
  const decisions = inputs.map(input => {
    const peak = peakOverride ?? input.peakMbps;
    const reservation = (row: DecisionInput["candidates"][number]): Reservation[] =>
      row.resources.map(resource => ({ resource, upload: peak, download: peak }));
    const ranked = rankPaths(input.candidates.map(row => {
      const capacity = ledger.check(reservation(row));
      const reasons = [...row.reasons, ...capacity.flatMap(resource => resource.result ? [resource.result] : [])];
      if (row.score === null || row.score < minimumScore) reasons.push("score-below-threshold");
      return { ...row, capacity, reasons: [...new Set(reasons)] };
    }));
    const first = ranked.find(row => row.id === input.preferred && row.reasons.length === 0) ??
      ranked.find(row => row.reasons.length === 0);
    const current = ranked.find(row => row.id === input.observed);
    if (first) ledger.reserve(reservation(first));
    return {
      ruleId: input.ruleId, proposed: first?.id ?? null, alternatives: ranked, peakMbps: peak, recommendProtocol: input.recommendProtocol,
      existing: { action: "keep-current" as const, observedPathId: input.observed,
        advice: !current ? "path-unobserved" : current.reasons.length ? "inspect-current" : "healthy-current" },
    };
  });
  return { capacity, decisions };
}
