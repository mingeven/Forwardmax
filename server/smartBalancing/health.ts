import { healthMetrics, type HealthMetric, type HealthWeights } from "../../shared/smartBalancing";

export type EvidenceSource = "nic" | "agent-host" | "rule-runtime" | "tunnel-probe" | "probe-history" | "availability-history";
export type HealthEvidence = {
  value: number | null;
  at: number | null;
  maxAgeMs: number;
  source: EvidenceSource;
  status?: "unsupported" | "ambiguous" | "stale";
};

const ceilings: Record<HealthMetric, number> = {
  bandwidth: 100, rtt: 300, retransmits: 10, congestion: 1, connection: 1,
  cpu: 100, memory: 100, stability: 1,
};
const favourable: ReadonlySet<HealthMetric> = new Set(["connection", "stability"]);

export function scoreHealth({
  metrics, weights, applicable, now, reasons = [],
}: {
  metrics: Partial<Record<HealthMetric, HealthEvidence>>;
  weights: HealthWeights;
  applicable: readonly HealthMetric[];
  now: number;
  reasons?: string[];
}) {
  const included = new Set(applicable);
  const detail = healthMetrics.filter(key => included.has(key)).map(key => {
    const sample = metrics[key];
    const { value, at } = sample ?? { value: null, at: null };
    const status = sample?.status ?? (
      value === null || !Number.isFinite(value) || value < 0 || at === null || !Number.isFinite(at) || at <= 0 || at > now ||
      ((key === "cpu" || key === "memory" || favourable.has(key)) && value > ceilings[key])
        ? "missing"
        : sample && now - at > sample.maxAgeMs ? "stale" : "valid"
    );
    const ratio = status === "valid" ? Math.min(value! / ceilings[key], 1) : null;
    const score = ratio === null ? null : 100 * (favourable.has(key) ? ratio : 1 - ratio);
    return { key, value, at, source: sample?.source ?? null, status, weight: weights[key], score };
  });
  const total = detail.reduce((sum, row) => sum + row.weight, 0);
  const valid = detail.filter(row => row.score !== null);
  const observed = valid.reduce((sum, row) => sum + row.weight, 0);
  return {
    score: observed ? Math.round(valid.reduce((sum, row) => sum + row.score! * row.weight, 0) / observed) : null,
    confidence: total ? Math.round(100 * observed / total) : 0,
    reasons: [...new Set(reasons)],
    detail,
  };
}
