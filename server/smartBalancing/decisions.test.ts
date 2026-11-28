import assert from "node:assert/strict";
import test from "node:test";
import { simulateDecisions, type DecisionInput } from "./decisions";

test("replay respects shared bandwidth, rule pins and preserves current sessions", () => {
  const row: DecisionInput = {
    ruleId: 1, observed: 9, pinnedPathId: null, normalMbps: 7, peakMbps: 12,
    candidates: [
      { id: 7, score: 95, confidence: 80, reasons: [], resources: ["shared"], backup: false, priority: 0 },
      { id: 8, score: 90, confidence: 80, reasons: ["excluded"], resources: ["unavailable"], backup: false, priority: 0 },
    ],
  };
  const resources = { shared: {
    limits: { upload: 32, download: 32 }, load: { upload: 0, download: 0 }, fixedReserve: 0, totalLimit: null,
  } };
  const decisions = [row, { ...row, ruleId: 2 }, { ...row, ruleId: 3 }];
  const baseline = simulateDecisions(decisions, resources, 25);
  assert.deepEqual(baseline.decisions.map(entry => entry.proposed), [7, 7, null]);
  assert.deepEqual(baseline.decisions[2].existing, { action: "keep-current", observedPathId: 9, advice: "path-unobserved" });
  assert.ok(baseline.decisions[2].alternatives[0].reasons.includes("capacity-insufficient"));
  assert.deepEqual(simulateDecisions(decisions, resources, 50).decisions.map(entry => entry.proposed), [7, null, null]);
});
