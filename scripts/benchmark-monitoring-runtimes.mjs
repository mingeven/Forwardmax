import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { MonitoringLive } from "../server/monitoringLive.ts";

const binary = path.resolve(process.argv[2] || "dist/agent/forwardx-runtime-linux-amd64");
const work = await fs.mkdtemp(path.join(os.tmpdir(), "fwx-monitor-load-"));
const close = [];
const activeClients = [];
const processes = [];
const configured = 120;
const soakRounds = Number(process.env.FORWARDMAX_MONITORING_SOAK_ROUNDS || 0);
assert.ok(Number.isInteger(soakRounds) && soakRounds >= 0 && soakRounds <= 300, "invalid soak duration");
const bytes = new Array(configured).fill(0);
const start = Date.now();
const monotonicStart = performance.now();
const payload = Buffer.alloc(8192, 65);
const live = new MonitoringLive();
let targetRate = 7;
let timer;
let apiBytes = 0;
const dial = port => new Promise((resolve, reject) => {
  const client = net.connect(port, "127.0.0.1");
  client.once("error", reject).once("connect", () => resolve(client));
});
async function listen(server) {
  close.push(() => server.close());
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return server.address().port;
}
const service = (name, ingress, dest) => ({
  name, addr: "127.0.0.1:" + ingress, handler: { type: "tcp" }, listener: { type: "tcp" },
  metadata: { enableStats: true, "observer.resetTraffic": false },
  forwarder: { nodes: [{ name: "target", addr: "127.0.0.1:" + dest }] },
});
async function runtime(name, services) {
  const socketPath = path.join(work, name + ".sock");
  const configPath = path.join(work, name + ".json");
  await fs.writeFile(configPath, JSON.stringify({ api: { addr: "unix://" + socketPath }, services }));
  const process = spawn(binary, ["-C", configPath], { stdio: "ignore" });
  processes.push(process);
  return socketPath;
}
function snapshot(socketPath) {
  return new Promise((resolve, reject) => {
    const request = http.get({ socketPath, path: "/config", timeout: 1000 }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk)).on("error", reject).on("end", () => {
        try {
          assert.equal(response.statusCode, 200);
          const body = Buffer.concat(chunks);
          apiBytes += body.byteLength;
          resolve(JSON.parse(body.toString()).services);
        } catch (err) { reject(err); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("runtime snapshot timed out"))).on("error", reject);
  });
}
async function sample(sockets) {
  const rows = await Promise.all(sockets.map(snapshot));
  const tick = Math.round(performance.now() - monotonicStart);
  rows.forEach((list, host) => {
    assert.equal(list.length, configured / sockets.length);
    assert.ok(live.record(host + 1, { process: "bench:" + host, startedAt: start,
      sampledAt: start + tick, tick, interfaces: [], rules: list.map(row => {
        const stats = row.status.stats;
        return { id: Number(row.name.split("-").at(-1)), rx: stats.inputBytes, tx: stats.outputBytes,
          currentTCP: stats.currentConns, source: "gost-native-v1", epoch: "c".repeat(64) };
      }) }));
  });
}
async function proc(pid) {
  const stat = (await fs.readFile("/proc/" + pid + "/stat", "utf8")).split(") ")[1].split(" ");
  const status = await fs.readFile("/proc/" + pid + "/status", "utf8");
  return { ticks: Number(stat[11]) + Number(stat[12]), rssKiB: Number(status.match(/^VmRSS:\s+(\d+)/m)[1]) };
}
async function reservePorts(count) {
  const servers = Array.from({ length: count }, () => net.createServer());
  const ports = await Promise.all(servers.map(listen));
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  return ports;
}
async function window(sockets, active, phase, rounds) {
  const initial = await Promise.all(processes.map(p => proc(p.pid)));
  const startBytes = bytes.slice();
  const begin = performance.now(), startApi = apiBytes;
  let estimate;
  let observedTotal = 0;
  const warnings = new Map();
  for (let round = 0; round < rounds; round++) {
    await wait(2000);
    await sample(sockets);
    estimate = Array.from({ length: active }, (_, rule) => live.rule(rule % 2 + 1, rule + 1));
    observedTotal += estimate.reduce((sum, rule) => sum + (rule.rate?.rx ?? 0), 0);
    estimate.forEach((rule, index) => {
      if (phase === "burst" && rule.warning && !warnings.has(index)) warnings.set(index, performance.now() - begin);
    });
    assert.ok(activeClients.every(row => !row.socket.destroyed), "all existing TCP sockets must survive");
  }
  const elapsed = performance.now() - begin;
  const received = bytes.slice(0, active).reduce((sum, value, rule) => sum + value - startBytes[rule], 0);
  const observed = observedTotal / rounds;
  const measured = received * 8 / elapsed / 1000;
  const error = Math.abs(measured - observed) / measured;
  const final = await Promise.all(processes.map(p => proc(p.pid)));
  const events = live.pending(1024).filter(([, event]) => event.type === "bandwidth_burst").length;
  console.log(JSON.stringify({ phase, active, configured, ingresses: 2, exits: 2, elapsedMs: Math.round(elapsed),
    receivedBytes: received, receiverMbps: measured, observedMbps: observed, errorPercent: error * 100,
    liveTCP: estimate.reduce((sum, row) => sum + (row.latest?.currentTCP ?? 0), 0),
    burstEvents: events, warningSampleMs: warnings.size ? Math.round(Math.max(...warnings.values())) : null,
    runtimeRSSKiB: final.map(row => row.rssKiB),
    runtimeCpuTicks: final.map((row, id) => row.ticks - initial[id].ticks), unixAPIRxBytes: apiBytes - startApi }));
  assert.ok(error < 0.05, "receiver and native listener rate differ by 5% or more");
  if (phase === "burst" || phase === "soak") assert.equal(events, active);
}
try {
  const cgroupCpu = (await fs.readFile("/sys/fs/cgroup/cpu.max", "utf8")).trim();
  const cgroupMemory = Number((await fs.readFile("/sys/fs/cgroup/memory.max", "utf8")).trim());
  if (process.env.FORWARDMAX_REQUIRE_LIMITS === "1") {
    const [quota, period] = cgroupCpu.split(/\s+/).map(Number);
    assert.equal(quota / period, 2);
    assert.equal(cgroupMemory, 1024 ** 3);
  }
  console.log(JSON.stringify({ cgroupCpu, cgroupMemory }));
  const sinkPorts = await Promise.all(bytes.map((_, i) => listen(net.createServer(conn => {
    close.push(() => conn.destroy());
    conn.on("data", data => { bytes[i] += data.length; });
  }))));
  const reserved = await reservePorts(configured * 2);
  const ports = reserved.slice(0, configured), exit = reserved.slice(configured);
  const perHost = (create, host) => ports.flatMap((_, i) => i % 2 === host ? [create(i)] : []);
  const exitSockets = await Promise.all([0, 1].map(host => runtime("exit" + host, perHost(i => service("exit-" + (i + 1), exit[i], sinkPorts[i]), host))));
  const sockets = await Promise.all([0, 1].map(host => runtime("entry" + host, perHost(i => service("entry-" + (i + 1), ports[i], exit[i]), host))));
  for (let retry = 0; ; retry++) {
    try { await Promise.all(exitSockets.map(snapshot)); await sample(sockets); break; }
    catch (error) { if (retry === 39) throw error; await wait(150); }
  }
  const addClients = async active => {
    for (let i = activeClients.length; i < active; i++) {
      const socket = await dial(ports[i]);
      socket.on("error", () => {});
      activeClients.push({ socket, sent: 0, budget: 0 });
    }
  };
  await addClients(12);
  let prior = performance.now();
  timer = setInterval(() => {
    const now = performance.now();
    for (const row of activeClients) {
      row.budget += (now - prior) * targetRate * 125;
      for (let chunk = 0; chunk < 12 && row.sent + payload.length <= row.budget && !row.socket.writableNeedDrain; chunk++) {
        row.sent += payload.length;
        row.socket.write(payload);
      }
    }
    prior = now;
  }, 20);
  await window(sockets, 12, "steady", 8);
  await addClients(24);
  await window(sockets, 24, "steady", 12);
  live.acknowledge(live.pending(1024).map(([id]) => id));
  targetRate = 12;
  await window(sockets, 24, "burst", 5);
  if (soakRounds > 0) {
    targetRate = 7;
    await window(sockets, 24, "soak", soakRounds);
  }
} finally {
  clearInterval(timer);
  for (const row of activeClients) row.socket.destroy();
  for (const cleanup of close) cleanup();
  for (const process of processes) process.kill("SIGTERM");
  await fs.rm(work, { recursive: true, force: true });
}
