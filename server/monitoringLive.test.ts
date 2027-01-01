import assert from "node:assert/strict";
import { test } from "node:test";
import { MonitoringLive } from "./monitoringLive";
import { evaluateMonitoringCapacity, monitoringCapacitySchema, monitoringHistorySeries } from "../shared/monitoring";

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

test("warns on the first large sample and records independent growth and new-traffic events", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  let total = 0, newTotal = 0;
  for (let round = 0; round <= 10; round++) {
    const growth = round >= 9;
    now = start + round * 2000;
    total += (growth ? 12 : 7) * 250_000;
    newTotal += growth ? 7 * 250_000 : 0;
    const payload = sample(now - start, total, 0);
    live.record(1, { ...payload, active: true, rules: [
      payload.rules[0], { ...payload.rules[0], id: 9, rx: newTotal },
    ] });
    if (round === 9) {
      assert.equal(live.rule(1, 8).warning?.onset, "growth");
      assert.equal(live.rule(1, 9).warning?.onset, "new_traffic");
      assert.equal(live.pending().length, 0);
    }
  }
  assert.equal(live.active(1), true);
  assert.deepEqual(live.pending().map(([, event]) => [event.instanceId, event.type]), [[8, "bandwidth_burst"], [9, "bandwidth_burst"]]);
  live.acknowledge(live.pending().map(([id]) => id));
  assert.equal(live.pending().length, 0);
});

test("requires attributable TCP evidence for congestion and confirms and recovers on consecutive samples", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  for (let round = 0; round < 10; round++) {
    now = start + round * 2000;
    const payload = sample(now - start, round * 1_750_000, 0);
    const degraded = round >= 5 && round <= 6;
    live.record(1, { ...payload, tcp: { current: 100, failed: 50, retransmits: 999 },
      rules: [{ ...payload.rules[0], clientTCP: { sockets: 1, sendQueueBytes: degraded ? 100_000 : 0,
        rttMs: degraded ? 210 : 12, retransmits: degraded ? 5 : 0 } }] });
    if (round === 4) assert.equal(live.pending().length, 0);
    if (round === 5) assert.ok(live.rule(1, 8).congestionWarning);
    if (round === 6) assert.ok(live.rule(1, 8).congestion);
  }
  assert.deepEqual(live.pending().map(([, event]) => event.type), ["tcp_congestion", "tcp_recovered"]);
  assert.equal(live.rule(1, 8).congestion, null);
});

test("corroborated moderate congestion warns early but needs two strong samples to confirm", () => {
  let now = start;
  let bytes = 0;
  const live = new MonitoringLive(() => now);
  live.record(1, sample(0, 0, 0));
  const record = (mbps: number, rttMs: number, sendQueueBytes: number, retransmits: number) => {
    now += 1000;
    bytes += mbps * 125_000;
    const payload = sample(now - start, bytes, bytes);
    live.record(1, { ...payload, rules: [{ ...payload.rules[0], clientTCP: { sockets: 1, rttMs, sendQueueBytes, retransmits } }] });
  };
  record(7, 15, 0, 0);
  record(7, 15, 0, 0);
  record(7, 15, 0, 0);
  record(7, 145, 47_784, 1);
  assert.equal(live.rule(1, 8).congestionWarning, null, "a sustained flow has no early warning");
  record(4, 145, 47_784, 1);
  assert.ok(live.rule(1, 8).congestionWarning);
  assert.equal(live.pending().length, 0);
  record(2, 250, 95_000, 0);
  assert.equal(live.rule(1, 8).congestion, null);
  assert.equal(live.pending().length, 0);
  record(2, 275, 100_000, 0);
  assert.ok(live.rule(1, 8).congestion);
  assert.deepEqual(live.pending().map(([, event]) => event.type), ["tcp_congestion"]);
});

test("stable new traffic becomes a baseline for the next growth event", () => {
  let now = start;
  let total = 0;
  const live = new MonitoringLive(() => now);
  for (let round = 0; round <= 28; round++) {
    now = start + round * 2000;
    total += (round < 9 ? 0 : round < 23 ? 7 : 12) * 250_000;
    live.record(1, sample(now - start, total, 0));
  }
  const events = live.pending().map(([, event]) => event);
  assert.deepEqual(events.map(event => [event.type, "onset" in event.details && event.details.onset]),
    [["bandwidth_burst", "new_traffic"], ["bandwidth_burst", "growth"]]);
});

test("physical samples use actual elapsed time, retain a burst and reject replay", () => {
  const origin = 1_799_000_000_000;
  let now = origin;
  const live = new MonitoringLive(() => now);
  const process = "physical-test:1";
  const snapshot = (tick: number, rx: number, tx: number, identity = "7") => ({
    tick, defaultInterface: "eth1",
    interfaces: [{ name: "eth1", rx, tx, drops: 0, errors: 0, identity },
      { name: "bridge", rx, tx, drops: 0, errors: 0, identity: "8" }],
  });
  function record(samples: ReturnType<typeof snapshot>[], sentTick: number, id = process, startedAt = origin) {
    now = origin + sentTick;
    return live.recordHostInterfaces(1, { process: id, startedAt, sentTick, samples });
  }
  assert.equal(record([snapshot(1000, 0, 0), snapshot(2100, 2_750_000, 1_375_000), snapshot(3000, 2_750_000, 1_375_000)], 3200), true);
  assert.equal(live.host(1).rate?.rx, 0);
  assert.deepEqual(live.host(1).points.map(point => [point.rx, point.tx]), [[20, 10], [0, 0]]);
  assert.equal(live.host(1, "bridge").points[0]?.rx, 20);
  assert.equal(record([snapshot(2100, 100_000_000, 0)], 3300), false);
  assert.equal(live.host(1).rate?.rx, 0);
  assert.equal(record([snapshot(4000, 50, 70, "9")], 4100), true);
  assert.equal(live.host(1).status, "baseline");
  assert.equal(record([snapshot(5000, 51, 71, "9")], 5100), true);
  now = origin + 18_000;
  assert.equal(live.host(1).status, "stale");
  assert.equal(live.host(1).rate, null);
  assert.equal(record([snapshot(5000, 51, 71, "9")], 19_000), false);
});

test("batched kernel counters keep their own clock, expire and never overwrite native rule samples", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  const report = (tick: number, observed: number, rx: number | null) => {
    now = start + tick;
    return live.record(1, {
      ...sample(tick, tick * 1000, tick * 500),
      kernelRules: { tick: observed, rules: rx === null ? [] : [
        { id: 9, rx, tx: 0, source: "native-nft-v1", epoch },
      ] },
    });
  };
  assert.equal(report(1000, 500, 0), true);
  assert.equal(live.kernelRule(1, 9).status, "baseline");
  assert.equal(report(7000, 5500, 6_250_000), true);
  assert.equal(live.kernelRule(1, 9).rate?.rx, 10);
  assert.equal(live.kernelRule(1, 9).rate?.intervalMs, 5000);
  assert.equal(report(8000, 5500, 99_000_000), true);
  assert.equal(live.kernelRule(1, 9).rate?.rx, 10);
  assert.equal(live.rule(1, 8).rate?.rx, 8);
  assert.equal(report(9000, 8500, 17), true);
  assert.equal(live.kernelRule(1, 9).status, "baseline");
  assert.equal(live.kernelRule(1, 9).rate, null);
  assert.equal(report(40_000, 38_500, 37_500_017), true);
  assert.equal(live.kernelRule(1, 9).rate?.rx, 10);
  assert.equal(live.kernelRule(1, 9).rate?.intervalMs, 30_000);
  assert.equal(report(50_000, 49_000, null), true);
  assert.equal(live.kernelRule(1, 9).status, "missing");
  assert.equal(report(58_000, 57_000, 47_500_017), true);
  assert.equal(live.kernelRule(1, 9).status, "baseline");
  now += 45_000;
  assert.equal(live.kernelRule(1, 9).status, "stale");
});

test("mixed protocol counters, resets and legacy agents never invent a split", () => {
  let now = start;
  const live = new MonitoringLive(() => now);
  const send = (tick: number, tcp: number, udp: number, adjustment = 0) => {
    now = start + tick;
    const data = sample(tick, tcp + udp + adjustment, udp);
    return live.record(1, { ...data, rules: [{ ...data.rules[0], tcp: { rx: tcp, tx: 0 }, udp: { rx: udp, tx: udp } }] });
  };
  send(0, 0, 0);
  send(1000, 125000, 800000);
  const mixed = live.rule(1, 8).rate!;
  assert.equal(mixed.rx, 7.4);
  assert.equal(mixed.tcp?.rx, 1);
  assert.equal(mixed.udp?.rx, 6.4);
  assert.equal(mixed.udp?.tx, 6.4);
  assert.equal(send(1000, 125000, 800000), false);
  send(2000, 0, 1600000);
  assert.equal(live.rule(1, 8).rate?.udp, undefined);
  send(3000, 0, 2400000, 1);
  assert.equal(live.rule(1, 8).rate?.udp, undefined);
  now += 1000;
  live.record(1, sample(4000, 3200000, 3200000));
  assert.ok(live.rule(1, 8).rate);
  assert.equal(live.rule(1, 8).rate?.udp, undefined);
  now += 15000;
  assert.equal(live.rule(1, 8).rate, null);
});

test("UDP degradation and recovery emit once even without TCP sessions", () => {
  for (const tcp of [0, 125000]) {
    let now = start, rx = 0;
    const live = new MonitoringLive(() => now);
    for (let i = 0; i <= 29; i++) {
      now = start + 1000*i;
      rx += i >= 12 && i < 23 ? 1000 : 800000;
      const data = sample(i*1000, rx + tcp*i, 0);
      live.record(1, { ...data, rules: [{ ...data.rules[0], tcp: {rx: tcp*i, tx: 0}, udp: {rx, tx: 0} }] });
    }
    assert.deepEqual(live.pending().map(([, row]) => row.type), ["udp_drop", "traffic_restored"]);
  }
});

test("protocol history records unique windows and preserves missing protocols", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/protocol-history-");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.DATABASE_CONFIG_PATH = dir+"/database.json";
  process.env.SQLITE_PATH = dir+"/db";
  const db = await import("./dbRuntime");
  const { ProtocolHistory, protocolHistory } = await import("./monitoringProtocolHistory");
  t.after(async () => { await db.closeDatabase(); rmSync(dir, {recursive:true, force:true}); });
  await db.connectDatabase({type:"sqlite",sqlite:{path:process.env.SQLITE_PATH}});
  await (await import("./dbSchema")).ensureDatabaseSchema();
  const history = new ProtocolHistory();
  const udp = {rx: 6.4, tx: 0, bytesRx: 800000, bytesTx: 0};
  const points = [1000,2000,3000].map(at => ({ at, intervalMs:1000, ...udp, udp }));
  history.observe(7, points);
  history.observe(7, points);
  history.observe(8, [{ ...points[0], udp: undefined }]);
  await history.flush(400000);
  const replay = new ProtocolHistory();
  replay.observe(7, points);
  replay.observe(9, points);
  await replay.flush(400000);
  assert.equal((await protocolHistory(9,0)).length, 1);
  const [window] = await protocolHistory(7,0);
  assert.equal(window.tcp,null);
  assert.equal(window.udp?.bytesRx,2400000);
  assert.equal(window.udp?.rx,6.4);
  assert.ok(Math.abs(window.peak - 6.4) < 0.0001);
  assert.deepEqual(await protocolHistory(8,0),[]);
});

test("history leaves holes across unrecorded buckets and preserves a measured zero", () => {
  for (const ms of [60_000, 300_000, 1_800_000]) {
    const row = (n: number, rx: number | null) => ({at: start + n * ms, rx, tx: rx});
    const measured = [row(1, 8), row(2, 0), row(100, 7), row(101, null)];
    assert.deepEqual(monitoringHistorySeries(measured, ms), [
      row(1, 8), row(2, 0), row(3, null), row(100, 7), row(101, null),
    ]);
    assert.deepEqual(monitoringHistorySeries([], ms), []);
    assert.equal(measured.length, 4);
  }
});
