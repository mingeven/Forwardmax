import assert from "node:assert/strict";
import test from "node:test";
import { defaultHealthWeights } from "../../shared/smartBalancing";
import { scoreHealth, type HealthEvidence } from "./health";

test("scores real zero, marks stale and unsupported values, and keeps admission independent", () => {
  const now = 20_000;
  const sample: HealthEvidence = { value: 0, at: now, maxAgeMs: 1000, source: "rule-runtime" };
  const result = scoreHealth({
    applicable: ["rtt", "stability", "retransmits", "cpu"], weights: defaultHealthWeights, now,
    reasons: ["offline"],
    metrics: {
      rtt: sample, stability: { ...sample, value: 1, at: now - 1001, source: "probe-history" },
      retransmits: { ...sample, status: "unsupported", value: null },
      cpu: { ...sample, source: "agent-host", value: 105 },
    },
  });
  assert.equal(result.score, 100);
  assert.equal(result.confidence, 31);
  assert.deepEqual(result.reasons, ["offline"]);
  assert.deepEqual(Object.fromEntries(result.detail.map(row => [row.key, row.status])),
    { rtt: "valid", retransmits: "unsupported", cpu: "missing", stability: "stale" });
  assert.equal(scoreHealth({ applicable: ["rtt"], metrics: {}, weights: defaultHealthWeights, now }).score, null);
});
