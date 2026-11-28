import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionInput } from "./decisions";
import { RecommendationStability } from "./stability";

test("counts distinct samples, damps scores, and immediately excludes failed preferred paths", () => {
  const stability = new RecommendationStability();
  const config = { observations: 2, hysteresis: 8, cooldownSeconds: 60 };
  const rules = (at: number, scores: number[], fail = false): DecisionInput[] => [{
    ruleId: 1, normalMbps: 7, peakMbps: 12, observed: 1, pinnedPathId: null,
    candidates: scores.map((score, i) => ({ id: i + 1, score, sampleAt: at, confidence: 100, resources: [],
      priority: 0, backup: false, reasons: i === 0 && fail ? ["offline"] : [] })),
  }];
  assert.ok(stability.evaluate(rules(1000,[80,70]), config, 1000)[0].candidates.every(row => row.reasons.length));
  assert.ok(stability.evaluate(rules(1000,[80,70]), config, 1500)[0].candidates.every(row => row.reasons.length));
  assert.ok(stability.evaluate(rules(2000,[80,70]), config, 2000)[0].candidates.every(row => !row.reasons.length));
  stability.record([{ ruleId: 1, proposed: 1 }], 2000);
  assert.equal(stability.evaluate(rules(3000,[40,95]), config, 3000)[0].preferred, 1);
  const offline = stability.evaluate(rules(4000,[40,95], true), config, 4000)[0];
  assert.equal(offline.preferred, null);
  assert.deepEqual(offline.candidates[0].reasons, ["offline"]);
  assert.deepEqual(stability.evaluate(rules(5000,[100,95]), config, 5000)[0].candidates[0].reasons, ["awaiting-consecutive-samples"]);
});
