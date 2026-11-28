import type { BalancingConfig } from "../../shared/smartBalancing";
import { CapacityLedger, estimateLoad, nodeLimits, remainingCapacity, type DirectionalMbps, type Reservation } from "./capacity";
import { evaluatePath, pathDemand, rankPaths } from "./paths";
import { nodeHealth, ruleHealth, type BalancingTelemetry } from "./telemetry";

export type CapacityInput = {
  limits: DirectionalMbps | null; load: DirectionalMbps | null; fixedReserve: number; totalLimit: number | null;
};
export type DecisionInput = {
  ruleId: number; normalMbps: number; peakMbps: number; pinnedPathId: number | null; observed: number | null;
  candidates: Array<{
    id: number; score: number | null; confidence: number; priority: number; backup: boolean; reasons: string[];
    resources: string[];
  }>;
};

export function buildCapacity(config: BalancingConfig, telemetry: BalancingTelemetry) {
  const loads = new Map<number, DirectionalMbps>();
  for (const node of telemetry.hosts) {
    const rate = node.online && node.live.rate;
    if (!rate) continue;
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
  const groups = new Map(config.groups.map(group => [group.id, group]));
  const excluded = new Set(config.groups.flatMap(group => group.members.filter(node => node.excluded).map(node => node.hostId)));
  const assessments = telemetry.rules.map(rule => ({ id: rule.id, name: rule.name, ...ruleHealth(rule, config.weights, now) }));
  const observations: Array<{ ruleId: number; candidate: ReturnType<typeof evaluatePath> }> = [];
  const decisions: DecisionInput[] = config.rules.map(policy => {
    const rule = rules.get(policy.ruleId);
    const candidates = policy.pathIds.map(id => {
      const path = paths.get(id)!;
      const evaluated = rule && evaluatePath(path, rule, config, telemetry, now, stability.get(path.tunnelId));
      if (evaluated) observations.push({ ruleId: rule!.id, candidate: evaluated });
      const reasons = [...(evaluated?.reasons ?? ["rule-unavailable"])];
      if (policy.pinnedPathId !== null && policy.pinnedPathId !== id) reasons.push("pinned-to-other-path");
      if (excluded.has(path.entryHostId) || excluded.has(path.exitHostId)) reasons.push("excluded");
      const member = groups.get(path.entryGroupId)?.members.find(row => row.hostId === path.entryHostId);
      if (!member) reasons.push("node-unavailable");
      return {
        id, score: evaluated?.score ?? null, confidence: evaluated?.health.confidence ?? 0,
        priority: evaluated?.priority ?? 0, backup: evaluated?.backup ?? false, reasons: [...new Set(reasons)],
        resources: pathDemand(path, 1, config).map(row => row.resource),
      };
    });
    const observed = observations.filter(row => row.ruleId === policy.ruleId && row.candidate.observed);
    return { ruleId: policy.ruleId, ...policy.demand, pinnedPathId: policy.pinnedPathId,
      observed: observed.length === 1 ? observed[0].candidate.id : null, candidates };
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
    const first = ranked.find(row => row.reasons.length === 0);
    if (first) ledger.reserve(reservation(first));
    return {
      ruleId: input.ruleId, proposed: first?.id ?? null, alternatives: ranked, peakMbps: peak,
      existing: { action: "keep-current" as const, observedPathId: input.observed },
    };
  });
  return { capacity, decisions };
}
