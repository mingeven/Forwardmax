import assert from "node:assert/strict";
import { test } from "node:test";
import { MonitoringLive } from "./monitoringLive";
import { evaluateMonitoringCapacity, monitoringCapacitySchema } from "../shared/monitoring";

const epoch = "a".repeat(64);
const start = 1_790_000_000_000;
function sample(tick: number, rx: number, tx: number, process = "boot:10:1", startedAt = start, runtime = epoch) {
  return { tick, process, startedAt, sampledAt: startedAt + tick, defaultInterface: "eth0",
    interfaces: [{ name: "eth0", rx, tx, errors: 0, drops: 0 }],
    rules: [{ id: 8, rx, tx, epoch: runtime, source: "gost-native-v1" }] };
}

test("uses actual monotonic elapsed time and accepts a measured zero", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  live.record(1, sample(0, 100, 200));
  assert.equal(live.rule(1, 8).status, "baseline");
  now += 2500;
  live.record(1, sample(2500, 2_187_600, 200));
  assert.equal(live.rule(1, 8).rate?.rx, 7);
  assert.equal(live.rule(1, 8).rate?.tx, 0);
  assert.equal(live.host(1).rate?.intervalMs, 2500);
  assert.equal(live.host(1, "eth9").status, "missing");
});

test("rejects duplicates, reordering and stale delivery while handling resets", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  live.record(1, sample(0, 100, 200));
  now += 3000;
  live.record(1, sample(3000, 1_000_100, 1_000_200));
  assert.equal(live.record(1, sample(3000, 2_000_000, 3_000_000)), false);
  assert.equal(live.record(1, sample(1500, 2_000_000, 3_000_000)), false);
  now += 3000;
  live.record(1, sample(6000, 12, 20));
  assert.equal(live.rule(1, 8).status, "baseline");
  now += 3000;
  live.record(1, sample(9000, 4000000, 5000000, "boot:10:1", start, "b".repeat(64)));
  assert.equal(live.rule(1, 8).status, "baseline");
  now += 3000;
  live.record(1, sample(100, 100, 0, "boot:20:1", start + 12000));
  assert.equal(live.rule(1, 8).status, "baseline");
  assert.equal(live.record(1, sample(12000, 999999999, 999999999)), false);
  now += 16000;
  live.record(1, sample(3100, 10000000, 10000000, "boot:20:1", start + 12000));
  assert.equal(live.rule(1, 8).status, "stale");
  assert.equal(live.rule(1, 8).rate, null);
});

test("detects sustained directional growth from 7 to 12 Mbps and recovers", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  let total = 0;
  live.record(1, sample(0, 0, 0));
  for (const rate of [7, 7, 7, 7, 7, 7, 7, 12, 12, 12, 12]) {
    now += 3000;
    total += rate * 3_000_000 / 8;
    live.record(1, sample(now - start, total, 0));
  }
  assert.equal(live.rule(1, 8).burst?.direction, "rx");
  assert.equal(live.rule(1, 8).burst?.baseline, 7);
  for (let step = 0; step < 3; step++) {
    now += 3000;
    total += 7 * 3_000_000 / 8;
    live.record(1, sample(now - start, total, 0));
  }
  assert.equal(live.rule(1, 8).burst, null);
});

test("separates contracted capacity from limits and shared usable headroom", () => {
  const dedicated = evaluateMonitoringCapacity(monitoringCapacitySchema.parse({ ratedIn: 50, ratedOut: 50, limitIn: 49, reserve: 4 }), 51, 47);
  assert.equal(dedicated.rx.usedPercent, 102);
  assert.equal(dedicated.rx.schedulable, 0);
  assert.equal(dedicated.status, "critical");
  const shared = evaluateMonitoringCapacity(monitoringCapacitySchema.parse({ type: "shared", ratedIn: 1000, availableOut: 80 }), 45, 10);
  assert.equal(shared.rx.usedPercent, null);
  assert.equal(shared.tx.schedulable, 70);
});

test("legacy UDP connection claims are ignored while native TCP counts remain available", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  const report = (tick: number) => {
    const payload = sample(tick, tick * 100, 0);
    return { ...payload, rules: [{ ...payload.rules[0], currentTCP: 1, currentUDP: 0 }] };
  };
  assert.equal(live.record(1, report(0)), true);
  now += 3000;
  assert.equal(live.record(1, report(3000)), true);
  const observed = live.rule(1, 8);
  assert.equal(observed.latest?.currentTCP, 1);
  assert.ok(observed.latest && !Object.hasOwn(observed.latest, "currentUDP"));
});
