import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MonitoringLive } from "../server/monitoringLive.ts";

const [, , file] = process.argv;
const { interface: nic, batches, observations, runs } = JSON.parse(readFileSync(file, "utf8"));
assert.ok(batches.length > 10);
const started = batches[0].startedAt;
let now = started;
const panel = new MonitoringLive(() => now);
const collected = new Map();
for (const batch of batches) {
  now = started + batch.sentTick;
  assert.ok(panel.recordHostInterfaces(1, batch));
  const { points } = panel.host(1, nic);
  for (const point of points) collected.set(point.at, { ...point, tick: point.at - started });
}
const points = [...collected.values()];

function weightedMbps(start, end, direction) {
  const selected = points.filter(point => point.tick - point.intervalMs >= start - 5 && point.tick <= end + 5);
  assert.ok(selected.length >= 1, "missing aligned counter samples");
  const bytes = selected.reduce((sum, point) => sum + point[direction === "rx" ? "bytesRx" : "bytesTx"], 0);
  const duration = selected.reduce((sum, point) => sum + point.intervalMs, 0);
  return { Mbps: bytes * 8 / duration / 1000, duration, samples: selected.length };
}
function payloadMbps(iperf) {
  if (!iperf) return null;
  return {
    forward: (iperf.end.sum_received?.bits_per_second ?? iperf.end.sum?.bits_per_second ?? 0) / 1e6,
    reverse: (iperf.end.sum_received_bidir_reverse?.bits_per_second ?? 0) / 1e6,
  };
}
for (const run of runs) {
  const rows = observations.filter(row => row.Sample.tick > run.Start + 300 && row.Sample.tick < run.End - 100);
  if (run.Name === "burst") {
    const active = points.filter(point => point.tick >= run.Start && point.tick - point.intervalMs <= run.End);
    const peak = Math.max(...active.map(point => Math.max(point.rx, point.tx)));
    assert.ok(peak > 35, `short burst peak was ${peak} Mbps`);
    console.log(JSON.stringify({ scenario: run.Name, peakMbps: peak, iperf: payloadMbps(run.Iperf) }));
    continue;
  }
  assert.ok(rows.length >= 2, `${run.Name}: fewer than two independent sysfs observations`);
  const first = rows[0];
  const last = rows.at(-1);
  const reference = key => (last[key] - first[key]) * 8 / (last.Sample.tick - first.Sample.tick) / 1000;
  const rx = weightedMbps(first.Sample.tick, last.Sample.tick, "rx");
  const tx = weightedMbps(first.Sample.tick, last.Sample.tick, "tx");
  const referenceRx = reference("RX"), referenceTx = reference("TX");
  const errorRx = Math.abs(rx.Mbps - referenceRx), errorTx = Math.abs(tx.Mbps - referenceTx);
  assert.ok(errorRx <= Math.max(0.15, referenceRx * 0.03), `${run.Name}: ingress window error ${errorRx}`);
  assert.ok(errorTx <= Math.max(0.15, referenceTx * 0.03), `${run.Name}: egress window error ${errorTx}`);
  if (run.Name === "idle") assert.ok(referenceRx < 0.15 && referenceTx < 0.15, "idle link was not quiet");
  console.log(JSON.stringify({ scenario: run.Name, iperf: payloadMbps(run.Iperf), rx, tx, referenceRx, referenceTx, errorRx, errorTx }));
}
now += 13_000;
assert.equal(panel.host(1, nic).status, "stale");
assert.equal(panel.host(1, nic).rate, null);
const last = batches.at(-1);
assert.equal(panel.recordHostInterfaces(1, last), false);
assert.equal(panel.host(1, nic).rate, null);
console.log(JSON.stringify({
  interface: nic, batches: batches.length, maximumPayloadBytes: Math.max(...batches.map(batch => Buffer.byteLength(JSON.stringify(batch)))),
  payloadBytes: batches.reduce((sum, batch) => sum + Buffer.byteLength(JSON.stringify(batch)), 0),
  elapsedMs: batches.at(-1).sentTick - batches[0].sentTick,
}));
