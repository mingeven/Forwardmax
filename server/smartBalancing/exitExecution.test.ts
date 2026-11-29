import assert from "node:assert/strict";
import { test } from "node:test";
import { executionSlots, exitExecutionConfig } from "./exitExecution";

test("exit execution defaults off and rejects overlapping rule and endpoint ownership", () => {
  assert.equal(exitExecutionConfig.parse({}).mode, "off");
  const group = { tunnelId: 1, entryHostId: 3, deviceGroupId: 4,
    rules: [{ id: 5 }], members: [{ hostId: 6 }, { hostId: 7 }] };
  assert.equal(exitExecutionConfig.parse({ mode: "isolated", tunnels: [group] }).tunnels[0].members[0].state, "drain");
  assert.equal(exitExecutionConfig.safeParse({ mode: "isolated", tunnels: [group, { ...group, tunnelId: 2 }] }).success, false);
  assert.equal(exitExecutionConfig.safeParse({ mode: "isolated", tunnels: [{ ...group, rules: [{ id: 5, lockedHostId: 8 }] }] }).success, false);
});

test("isolated partitions cannot assign the same shared headroom to competing entries", () => {
  const capacity = { limits: { upload: 160, download: 200 }, load: { upload: 25, download: 40 }, fixedReserve: 5, totalLimit: 200 };
  assert.equal(executionSlots(capacity, 25, 12, 2), 1);
  assert.equal(executionSlots({ ...capacity, totalLimit: null }, 25, 12, 2), 3);
  assert.equal(executionSlots({ ...capacity, load: null }, 25, 12, 2), 0);
});

test("resilience stays optional and limits local autonomy and probe timing", () => {
  assert.equal(exitExecutionConfig.parse({}).resilience, undefined);
  assert.equal(exitExecutionConfig.parse({ resilience: {} }).resilience?.autonomySeconds, 75);
  assert.equal(exitExecutionConfig.safeParse({ resilience: { autonomySlots: 5 } }).success, false);
  assert.equal(exitExecutionConfig.safeParse({ resilience: { probeIntervalMs: 500, probeTimeoutMs: 500 } }).success, false);
});
