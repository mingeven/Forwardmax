import assert from "node:assert/strict";
import test from "node:test";
import { defaultMonitoringCapacity } from "../../shared/monitoring";
import { CapacityLedger, estimateLoad, nodeLimits, remainingCapacity } from "./capacity";

test("shared capacity requires conservative limits and protects reserve, trend and full duplex ceilings", () => {
  assert.equal(nodeLimits({ ...defaultMonitoringCapacity, type: "shared", ratedIn: 100, ratedOut: 100 }), null);
  const load = estimateLoad([{ upload: 25, download: 10, at: 1000 }, { upload: 45, download: 5, at: 2000 }],
    { upload: 35, download: 20, at: 4000 });
  assert.deepEqual(load, { upload: 45, download: 30 });
  assert.deepEqual(remainingCapacity({ upload: 100, download: 80 }, load, 25, 5, 120),
    { upload: 25, download: 25, total: 10 });
  assert.equal(remainingCapacity({ upload: 100, download: 80 }, null, 25), null);
});

test("concurrent decisions cannot oversubscribe or partially debit shared boundaries", async () => {
  const ledger = new CapacityLedger([
    ["upstream", { upload: 24, download: 24, total: null }],
    ["entry", { upload: 24, download: 24, total: null }],
    ["unknown", null],
  ]);
  const ingress = { resource: "entry", upload: 12, download: 12 };
  assert.equal(ledger.reserve([ingress, { ...ingress, resource: "unknown" }]).accepted, false);
  const decisions = await Promise.all(Array.from({ length: 24 }, async () =>
    ledger.reserve([ingress, { ...ingress, resource: "upstream" }]).accepted));
  assert.equal(decisions.filter(Boolean).length, 2);
});
