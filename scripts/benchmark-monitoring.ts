import { performance } from "node:perf_hooks";
import { MonitoringLive } from "../server/monitoringLive";

const startedAt = 1_790_000_000_000;
const epoch = "a".repeat(64);
const percentile = (values: number[], rank: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * rank) - 1];

for (const activeRules of [12, 24]) {
  let tick = 0;
  const totalRules = 120;
  const live = new MonitoringLive(() => startedAt + tick);
  const timings: number[] = [];
  const cpu = process.cpuUsage();
  const heapBefore = process.memoryUsage().heapUsed;
  const counters = Array(totalRules).fill(0) as number[];
  let sources = 0;

  for (let round = 0; round < 360; round++) {
    const started = performance.now();
    tick += 3000;
    for (const host of [1, 2]) {
      const rules = Array.from({ length: totalRules / 2 }, (_, index) => {
        const id = (host - 1) * (totalRules / 2) + index;
        const active = index < activeRules / 2;
        counters[id] += active ? (round % 30 >= 20 ? 12 : 7) * 375_000 : 0;
        return { id: id + 1, rx: counters[id], tx: Math.floor(counters[id] / 8), source: "gost-native-v1", epoch };
      });
      live.record(host, { startedAt, process: `benchmark:${host}`, tick, sampledAt: startedAt + tick,
        defaultInterface: "eth0", interfaces: [{ name: "eth0", rx: tick * 1000, tx: tick * 100, errors: 0, drops: 0 }], rules });
    }
    sources = 0;
    for (let id = 1; id <= totalRules; id++) {
      if (live.rule(id <= totalRules / 2 ? 1 : 2, id).rate) sources++;
    }
    timings.push(performance.now() - started);
  }
  const used = process.cpuUsage(cpu);
  console.log(JSON.stringify({ activeRules, totalRules, syntheticHosts: 2, rounds: timings.length, sources,
    processCpuMs: (used.user + used.system) / 1000,
    roundP50Ms: percentile(timings, 0.5), roundP95Ms: percentile(timings, 0.95),
    heapChangeBytes: process.memoryUsage().heapUsed - heapBefore }));
}
