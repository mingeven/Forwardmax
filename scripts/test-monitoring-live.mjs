import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import dgram from "node:dgram";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

// Run inside a disposable image against an empty SQLite database. Data plane
// and control plane stay on IPv4 loopback. No external targets are contacted.
const base = "http://127.0.0.1:3000";
const compareResources = process.env.FORWARDMAX_MONITORING_COMPARE === "1";
const compareAtScale = compareResources && process.env.FORWARDMAX_MONITORING_COMPARE_SCALE === "1";
const expectedAgentVersion = process.env.FORWARDMAX_MONITORING_EXPECT_AGENT_VERSION;
const monitoringEvidenceFile = "/tmp/forwardmax-monitoring-evidence.json";
const cpuClock = compareResources ? Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim()) : 0;
const arch = process.arch === "x64" ? "amd64" : "arm64";
const agentBinary = process.env.FORWARDMAX_MONITORING_TEST_AGENT || `/app/dist/agent/forwardx-agent-linux-${arch}`;
if (process.env.FORWARDMAX_REQUIRE_LIMITS === "1") {
  const [quota, period] = fs.readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/).map(Number);
  const memory = Number(fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim());
  assert.equal(quota / period, 2, "effective cgroup CPU quota");
  assert.equal(memory, 1024 ** 3, "effective cgroup memory limit");
  if (compareResources) assert.equal(fs.readFileSync("/sys/fs/cgroup/memory.swap.max", "utf8").trim(), "0");
  console.log(JSON.stringify({ cgroupCPU: quota / period, cgroupMemory: memory }));
}
let cookie = "";
async function rpc(route, json, method = "GET") {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const options = { headers, method, signal: AbortSignal.timeout(10_000) };
  if (method === "POST") options.body = JSON.stringify({ json });
  const input = method === "GET" && json ? "?input=" + encodeURIComponent(JSON.stringify({ json })) : "";
  const response = await fetch(`${base}/api/trpc/${route}${input}`, options);
  const body = await response.json();
  assert.ok(response.ok, `${route} HTTP ${response.status}: ${body.error?.json?.message || ""}`);
  const session = response.headers.get("set-cookie");
  if (session) cookie = session.split(";", 1)[0];
  return body.result.data.json;
}
const get = (route, input) => rpc(route, input);
const post = (route, input) => rpc(route, input, "POST");
async function retry(task, attempts = 30, delayMs = 500) {
  let failure;
  for (let index = 0; index < attempts; index++) {
    try { return await task(); } catch (error) { failure = error; await wait(delayMs); }
  }
  throw failure;
}
function serverListen(server, port) {
  return new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
}

function connect(port) {
  return retry(() => new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.on("error", reject);
  }));
}

function fixturePanelPid() {
  const candidates = fs.readdirSync("/proc").flatMap(name => {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) return [];
    try {
      const [cmd, entry] = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      return cmd.split("/").at(-1) === "node" && entry === "dist/index.js" ? [Number(name)] : [];
    } catch { return []; }
  });
  assert.equal(candidates.length, 1, "requires a disposable container with exactly one Forwardmax panel");
  return candidates[0];
}

function fixtureFootprint() {
  const inventory = pid => {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    return { cpuTicks: Number(fields[11]) + Number(fields[12]), rssKiB: memory(pid) };
  };
  const memory = pid => Number(fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+) kB$/m)?.[1]);
  const sqliteBytes = Object.fromEntries(["", "-wal", "-shm"].map(suffix => {
    const name = "forwardx.db" + suffix;
    try { return [name, fs.statSync("/data/" + name).size]; }
    catch (error) { if (error.code === "ENOENT") return [name, 0]; throw error; }
  }));
  const loopback = fs.readFileSync("/proc/net/dev", "utf8").split("\n").find(line => line.trimStart().startsWith("lo:"));
  assert.ok(loopback, "requires the fixture IPv4 loopback interface");
  const usage = fs.readFileSync("/sys/fs/cgroup/cpu.stat", "utf8").match(/^usage_usec (\d+)$/m);
  assert.ok(usage, "requires actual cgroup CPU accounting");
  const peakPath = "/sys/fs/cgroup/memory.peak";
  return { sqliteBytes, cpuUsageMicroseconds: Number(usage[1]), loopbackRXBytes: Number(loopback.split(":")[1].trim().split(/\s+/)[0]),
    cgroupMemoryPeak: fs.existsSync(peakPath) ? Number(fs.readFileSync(peakPath, "utf8").trim()) : null,
    panelRSSKiB: memory(fixturePanelPid()), agentRSSKiB: memory(agent.pid),
    ...(compareResources ? {
      panel: inventory(fixturePanelPid()), agent: inventory(agent.pid),
      monitorWire: JSON.parse(fs.readFileSync(monitoringEvidenceFile, "utf8")),
    } : {}),
  };
}

async function recordFixtureAgentStacks() {
  const { probes } = JSON.parse(fs.readFileSync(monitoringEvidenceFile, "utf8"));
  if (probes) console.log(JSON.stringify({ kind: "bandwidth-agent-probes", probes }));
  process.kill(agent.pid, "SIGQUIT");
  await wait(700);
  const log = fs.readFileSync("/tmp/forwardmax-monitoring-agent.log", "utf8");
  const groups = new Map();
  for (const stack of log.split(/\n\n(?=goroutine \d+ )/)) {
    if (!/goroutine \d+ \[(?:running|runnable|IO wait|syscall)/.test(stack)) continue;
    const calls = stack.split("\n").flatMap(line => {
      const match = /^((?:main|net|internal\/poll)\.[\w().*]+)\(/.exec(line);
      return match ? [match[1]] : [];
    }).slice(0, 8);
    if (!calls.length) continue;
    const key = calls.join(" ← ");
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const stacks = [...groups].sort((a, b) => b[1] - a[1]).slice(0, 12);
  console.log(JSON.stringify({ kind: "bandwidth-agent-stacks", stacks }));
}

await retry(() => get("setup.status"));
const status = await get("setup.status");
assert.equal(status.hasAdmin, false, "requires a disposable instance");
if (!status.databaseConfigured) await post("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
const email = "monitoring@fixture.invalid";
const password = randomBytes(24).toString("hex");
await post("setup.createAdmin", { email, password, name: "Monitoring Lab" });
await post("auth.login", { username: email, password });
assert.ok(cookie);
if (process.env.FORWARDMAX_MONITORING_SCREENSHOT === "1") fs.writeFileSync("/tmp/forwardmax-monitoring-browser-cookie", cookie, { mode: 0o600 });
const discovery = await post("agentTokens.configureDiscovery", { enabled: true });
const discovered = await fetch(base + "/api/agent/discover", {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + discovery.key },
  body: JSON.stringify({ registrationId: randomBytes(32).toString("hex"), hostname: "IPv4 lab" }),
});
assert.ok(discovered.ok);
const registration = await discovered.json();
fs.writeFileSync("/tmp/forwardmax-monitoring-agent.json", JSON.stringify({ panelUrl: base, token: registration.token }), { mode: 0o600 });
if (!fs.existsSync("/usr/local/bin/forwardx-runtime")) {
  fs.symlinkSync(`/app/dist/agent/forwardx-runtime-linux-${arch}`, "/usr/local/bin/forwardx-runtime");
}
const logfile = fs.openSync("/tmp/forwardmax-monitoring-agent.log", "w", 0o600);
let agent;
const startAgent = () => {
  agent = spawn(agentBinary, ["-config", "/tmp/forwardmax-monitoring-agent.json"], {
    stdio: ["ignore", logfile, logfile],
    ...(compareResources && { env: { ...process.env, FORWARDMAX_MONITORING_EVIDENCE_FILE: monitoringEvidenceFile } }),
  });
};
startAgent();
const targetPort = 49192;
const sourcePort = 49193;
const verifyProtocols = process.env.FORWARDMAX_VERIFY_PROTOCOLS === "1";

// Measure the configured listener, not the loopback NIC. Keep the TCP test
// below independent of this window so its burst thresholds are unchanged.
async function measureDatagrams(ruleId, mixed) {
  const sink = dgram.createSocket("udp4");
  const sender = dgram.createSocket("udp4");
  let receivedBytes = 0;
  sink.on("message", data => { receivedBytes += data.length; });
  sink.bind(targetPort, "127.0.0.1");
  await once(sink, "listening");
  const read = async () => (await get("monitoring.snapshot", { view: "rules", ruleId })).rules[0];
  const packet = Buffer.alloc(1200, 0x41);
  let timer;
  try {
    const before = await retry(async () => {
      const row = await read();
      assert.ok(row?.counters?.udp);
      return row.counters.udp.rx;
    }, 55, 500);
    let sent = 0;
    let lastTick = performance.now(), target = 0, bytesPerMs = 800;
    timer = setInterval(() => {
      const now = performance.now();
      target += (now - lastTick) * bytesPerMs;
      lastTick = now;
      const due = Math.floor(target / packet.length);
      while (sent < due * packet.length) {
        sender.send(packet, sourcePort, "127.0.0.1");
        sent += packet.length;
      }
    }, 6);
    const points = new Map();
    for (let i = 0; i < 16; i++) {
      await wait(1000);
      const row = await read();
      if (i < 6 || !row.protocolRates?.udp || !row.protocolRates.tcp) continue;
      const { tcp, udp } = row.protocolRates;
      assert.ok(Math.abs(row.rx - tcp.rx - udp.rx) < 0.00001);
      if (!mixed) assert.equal(tcp.rx, 0);
      else assert.ok(tcp.rx > 0);
      points.set(row.at, { at: row.at, udp: udp.rx, tcp: tcp.rx, total: row.rx, ms: row.intervalMs });
    }
    if (mixed) {
      bytesPerMs = 25;
      const degraded = await retry(async () => {
        await wait(1000);
        const row = await read();
        assert.equal(row.drop?.kind, "udp_drop");
        assert.ok(row.protocolRates.tcp.rx > 0 && row.protocolRates.udp.rx < 0.5);
        return row;
      }, 14, 0);
      bytesPerMs = 800;
      const recovered = await retry(async () => {
        await wait(1000);
        const row = await read();
        assert.ok(!row.drop && row.protocolRates.udp.rx >= 6 && row.protocolRates.tcp.rx > 0);
        return row;
      }, 12, 0);
      console.log(JSON.stringify({kind:"udp-recovery", degraded:degraded.protocolRates, recovered:recovered.protocolRates}));
    }
    clearInterval(timer);
    const values = [...points.values()];
    assert.ok(values.length >= 3, "UDP samples missing");
    const measured = values.reduce((n, p) => n + p.udp * p.ms, 0) / values.reduce((n, p) => n + p.ms, 0);
    const row = await retry(async () => {
      const snapshot = await read();
      assert.equal(snapshot.counters.udp.rx - before, sent, "listener byte delta");
      return snapshot;
    });
    console.log(JSON.stringify({ kind:"protocol-transfer", mixed, measured, sent, receivedBytes,
      panelBytes:row.counters.udp.rx - before, points:values }));
    assert.equal(receivedBytes, sent, "datagram delivery");
    assert.ok(Math.abs(measured - 6.4) / 6.4 <= 0.05, "UDP stable window error");
  } finally {
    clearInterval(timer);
    sender.close();
    sink.close();
  }
}
let received = 0;
let backgroundAccepts = 0;
const backgroundReceived = [];
const backgroundSockets = [];
const backgroundTarget = compareAtScale ? net.createServer(connection => {
  backgroundAccepts++;
  if (backgroundAccepts === 2_000) console.log(JSON.stringify({ kind: "bandwidth-probe-trace" }));
  let index;
  connection.on("data", data => {
    index ??= backgroundReceived.push(0) - 1;
    backgroundReceived[index] += data.length;
  });
  connection.on("error", () => {});
}) : null;
const target = net.createServer(socket => {
  socket.on("data", data => { received += data.length; });
  socket.on("error", () => {});
});
let socket;
try {
  const host = await retry(async () => {
    const state = await get("monitoring.snapshot", { view: "hosts" });
    const host = state.hosts.find(row => row.online);
    assert.ok(host, "Agent not reported online");
    return host;
  });
  if (expectedAgentVersion) assert.equal(host.version, expectedAgentVersion);
  await post("monitoring.capacity", {
    hostId: host.id, config: {
      ratedIn: 50, ratedOut: 50, limitIn: 49, limitOut: 49, reserve: 5, interface: "lo", roles: ["entry"], warning: 70, critical: 90,
    },
  });
  await serverListen(target, targetPort);
  const rule = await post("rules.create", {
    hostId: host.id, name: "Loopback TCP stream", forwardType: "gost", protocol: verifyProtocols ? "both" : "tcp", sourcePort, targetIp: "127.0.0.1", targetPort,
  });
  const ruleId = Number(rule.id);
  assert.ok(ruleId > 0);
  const businessId = await post("monitoring.saveBusiness", {
    name: "Lab stream", code: "LAB-01", studio: "Local fixture", notes: "", normalMbps: 7, peakMbps: 12, enabled: true, priority: 5, ruleIds: [ruleId],
  });
  await post("monitoring.markBusiness", { businessId, type: "live_started" });
  if (process.env.FORWARDMAX_MONITORING_SCREENSHOT === "1")
    fs.writeFileSync("/tmp/forwardmax-monitoring-ui-ids", JSON.stringify({ hostId: host.id, ruleId, businessId }));
  const backgroundPorts = [];
  if (backgroundTarget) {
    await serverListen(backgroundTarget, 49194);
    // Apply the fixture inventory to both Agents in one synchronization,
    // without interleaving 119 single-rule configuration refreshes with load.
    process.kill(agent.pid, "SIGSTOP");
    try {
      for (let index = 0; index < 119; index++) {
        const port = 28000 + index;
        await post("rules.create", { hostId: host.id, name: `Load rule ${index + 2}`, forwardType: "gost", protocol: "tcp",
          sourcePort: port, targetIp: "127.0.0.1", targetPort: 49194 });
        if (index < 23) backgroundPorts.push(port);
      }
    } finally {
      process.kill(agent.pid, "SIGCONT");
    }
  }
  // Wait for GOST to bring up the configured listener.
  await get("monitoring.snapshot", { view: "rules" });
  if (verifyProtocols) await measureDatagrams(ruleId, false);
  socket = await connect(sourcePort);
  for (const port of backgroundPorts) backgroundSockets.push(await connect(port));
  if (compareAtScale) {
    try {
      await retry(async () => {
        const accepts = backgroundAccepts;
        await wait(4_000);
        assert.ok(backgroundAccepts - accepts <= 720, `${backgroundAccepts - accepts} connections in the configuration settling window`);
      }, 5, 0);
    } catch (error) {
      await recordFixtureAgentStacks();
      throw error;
    }
  }
  const openingConnections = backgroundAccepts;
  const beforeFootprint = compareResources || process.env.FORWARDMAX_VERIFY_DISCONNECT === "1" ? fixtureFootprint() : null;
  // File notifications can be coalesced. Record them separately from file size
  // and do not use them as a count of SQL statements or commits.
  let sqliteChanges = 0;
  const sqliteWatch = compareResources ? fs.watch("/data", (_, name) => {
    if (name === "forwardx.db" || name === "forwardx.db-wal") sqliteChanges++;
  }) : null;
  const chunk = Buffer.alloc(8192, 65);
  let rateMbps = 7;
  let expectedBytes = 0, sent = 0, last = performance.now(), backgroundExpected = 0;
  const backgroundSent = backgroundPorts.map(() => 0);
  const timer = setInterval(() => {
    const now = performance.now();
    expectedBytes += (now - last) * rateMbps * 125;
    backgroundExpected += (now - last) * 7 * 125;
    last = now;
    for (let count = 0; !socket.destroyed && count < 12 && sent + chunk.length <= expectedBytes; count++) {
      sent += chunk.length;
      if (!socket.write(chunk)) break;
    }
    for (const [index, backgroundSocket] of backgroundSockets.entries()) {
      for (let count = 0; !backgroundSocket.destroyed && !backgroundSocket.writableNeedDrain && count < 12 &&
        backgroundSent[index] + chunk.length <= backgroundExpected; count++) {
        backgroundSent[index] += chunk.length;
        backgroundSocket.write(chunk);
      }
    }
  }, 20);
  const measurements = [];
  try {
    const started = performance.now();
    const phases = process.env.FORWARDMAX_MONITORING_FAST === "1" ? [18_000, 12_000] : [27_000, 15_000];
    let burst = false, baseline = 0, peak = 0, maxTcpSessions = 0;
    let sourceAt = null;
    let updateDelay;
    let warningDelay;
    let lastBytes = received;
    let previousRead = started;
    let period = 0;
    const phaseEnd = started + phases[0] + phases[1];
    while (performance.now() < phaseEnd) {
      await wait(1000);
      if (performance.now() - started >= phases[0] && period === 0) {
        rateMbps = 12;
        period = 1;
      }
      const snapshot = await get("monitoring.snapshot", { view: "rules", ruleId });
      const current = snapshot.rules[0];
      assert.ok(current && current.business?.id === businessId);
      const readAt = performance.now();
      const reference = (received - lastBytes) * 8 / (readAt - previousRead) / 1000;
      lastBytes = received;
      previousRead = readAt;
      if (current.rx !== null && current.at !== sourceAt) {
        sourceAt = current.at;
        maxTcpSessions = Math.max(maxTcpSessions, current.currentTCP ?? 0);
        const elapsed = readAt - started;
        measurements.push({ targetMbps: rateMbps, elapsedMs: Math.round(elapsed),
          sampleAgeMs: snapshot.at - current.at, referenceMbps: Number(reference.toFixed(3)), rx: current.rx, tx: current.tx,
          ingressRttMs: current.clientTCP?.rttMs ?? null });
        if (elapsed > 7000 && elapsed < phases[0] - 600) baseline = current.rx;
        if (period === 1 && elapsed >= phases[0] + 4500) peak = Math.max(peak, current.rx);
        if (period === 1 && current.warning?.onset === "growth") warningDelay ??= Math.round(elapsed - phases[0]);
        if (current.burst) {
          burst = true;
          updateDelay ??= Math.round(elapsed - phases[0]);
        }
      }
    }
    assert.ok(Math.abs(baseline - 7) / 7 <= 0.075, `baseline ${baseline}`);
    assert.ok(peak >= 11.1 && peak <= 12.95, `peak ${peak}`);
    assert.ok(burst, "expected a sustained directional burst");
    assert.ok(maxTcpSessions > 0, "GOST active TCP sessions must be attributed to the sampled rule");
    assert.ok(received > 0 && !socket.destroyed, "the same TCP connection must survive sampling and the rate change");
    console.log(JSON.stringify({ baseline, peak, burst, warningAfterMs: warningDelay, burstAfterMs: updateDelay, received, maxTcpSessions, measurements }));
    if (!compareResources && !expectedAgentVersion && process.env.FORWARDMAX_MONITORING_SCREENSHOT !== "1") {
      await post("auth.logout", {});
      cookie = "";
      rateMbps = 7;
      const before = received;
      // A quiet interval longer than both the old browser lease and new
      // recovery cooldown. No monitor read or authenticated session remains.
      await wait(38_000);
      const secondStarted = Math.floor(Date.now() / 1000);
      rateMbps = 12;
      await wait(10_000);
      await post("auth.login", { username: email, password });
      const events = await get("monitoring.events", { page: 0 });
      assert.ok(events.rows.some(event => event.ruleId === ruleId && event.type === "bandwidth_burst" &&
        Number(event.createdAt) >= secondStarted), "a new burst must be persisted after logout");
      assert.ok(received > before && !socket.destroyed, "the original stream continues while logged out");
      console.log(JSON.stringify({ continuouslyForwardedBytes: received - before, postLogoutBurst: true }));
    }
    if (expectedAgentVersion) {
      const hostView = await get("monitoring.snapshot", { view: "hosts", hostId: host.id });
      const measuredHost = hostView.hosts.find(row => row.id === host.id);
      assert.equal(measuredHost?.version, expectedAgentVersion);
      assert.equal(measuredHost?.status, "fresh");
      console.log(JSON.stringify({ kind: "mixed-agent-compatible", agent: expectedAgentVersion, measuredMbps: baseline }));
    }
    if (process.env.FORWARDMAX_VERIFY_DISCONNECT === "1") {
      assert.equal(process.env.FORWARDMAX_REQUIRE_LIMITS, "1", "fault injection belongs only in the constrained fixture");
      const panelPid = fixturePanelPid();
      const scenarios = [
        { name: "isolated Agent paused", pid: agent.pid, checkStale: true },
        { name: "isolated panel paused", pid: panelPid, checkStale: false },
      ];
      for (const scenario of scenarios) {
        const pre = received;
        process.kill(scenario.pid, "SIGSTOP");
        try {
          await wait(16_000);
          if (scenario.checkStale) {
            const snapshot = await get("monitoring.snapshot", { view: "rules", ruleId });
            assert.equal(snapshot.rules[0].status, "stale");
            assert.equal(snapshot.rules[0].rx, null);
          }
          assert.ok(received > pre + 1_000_000 && !socket.destroyed, "control plane fault must preserve the stream");
        } finally {
          process.kill(scenario.pid, "SIGCONT");
        }
        const resumedAt = Date.now();
        await retry(async () => {
          const snapshot = await get("monitoring.snapshot", { view: "rules", ruleId });
          assert.ok(snapshot.rules[0].status === "fresh" && snapshot.rules[0].at >= resumedAt &&
            snapshot.rules[0].rx > 0, "resumed monitoring must publish a new sample");
        }, 30, 650);
        console.log(JSON.stringify({ scenario: scenario.name, continuedBytes: received - pre,
          recoveryMs: Date.now() - resumedAt, interruptedTCP: Number(socket.destroyed) }));
      }
    }
    if (verifyProtocols) await measureDatagrams(ruleId, true);
    if (beforeFootprint) {
      const after = fixtureFootprint();
      if (compareResources) {
        const milliseconds = after.monitorWire.sampledAt - beforeFootprint.monitorWire.sampledAt;
        assert.ok(cpuClock > 0 && milliseconds > 15_000);
        assert.equal(after.monitorWire.pid, beforeFootprint.monitorWire.pid, "the measured Agent must retain its process identity");
        const elapsed = performance.now() - started;
        const stats = name => ({
          singleCorePercent: (after[name].cpuTicks - beforeFootprint[name].cpuTicks) / cpuClock * 100_000 / elapsed,
          startRSSKiB: beforeFootprint[name].rssKiB, endRSSKiB: after[name].rssKiB,
        });
        const kbps = key => (after.monitorWire[key] - beforeFootprint.monitorWire[key]) * 8 / milliseconds;
        const rtts = measurements.map(row => row.ingressRttMs).filter(Number.isFinite).sort((a, b) => a - b);
        // TCPing also connects to the shared target. Its empty connections do
        // not represent load streams and must not enter the throughput check.
        const backgroundMbps = backgroundReceived.map(bytes => bytes * 8 / elapsed / 1_000);
        const interruptedTCP = [socket, ...backgroundSockets].filter(connection => connection.destroyed).length;
        assert.equal(interruptedTCP, 0, `the load fixture had ${interruptedTCP} interrupted TCP connections`);
        if (compareAtScale) {
          assert.equal(backgroundMbps.length, 23, `expected 23 streams with application payload across ${backgroundAccepts} accepted connections`);
          assert.ok(backgroundMbps.every(mbps => mbps >= 6.3 && mbps <= 7.7), `load stream rates ${backgroundMbps}`);
        }
        console.log(JSON.stringify({
          kind: "bandwidth-resources", rules: compareAtScale ? 120 : 1, streams: 1 + backgroundSockets.length,
          panel: stats("panel"), agent: stats("agent"),
          presenceBodyKbps: kbps("presenceBodyBytes"), monitoringBodyKbps: kbps("monitorBodyBytes"),
          sqliteBefore: beforeFootprint.sqliteBytes, sqliteAfter: after.sqliteBytes, sqliteChangeNotifications: sqliteChanges,
          transferMbps: received * 8 / elapsed / 1_000, backgroundTransferMbps: backgroundMbps.reduce((sum, value) => sum + value, 0),
          backgroundProbeConnections: Math.max(0, backgroundAccepts - Math.max(openingConnections, backgroundMbps.length)),
          backgroundConnectionsBeforeLoad: openingConnections,
          probeCounters: after.monitorWire.probes,
          elapsedMs: elapsed, ingressRttSamples: rtts.length, ingressRttP95Ms: rtts.at(Math.ceil(rtts.length * .95) - 1) ?? null,
          interruptedTCP,
        }));
        if (compareAtScale && backgroundAccepts - openingConnections > 1_440) {
          const unexpected = backgroundAccepts - openingConnections;
          await recordFixtureAgentStacks();
          assert.fail(`observed ${unexpected} additional accepted connections during steady load`);
        }
      }
      console.log(JSON.stringify({
        footprint: { before: beforeFootprint, after,
          cpuMicroseconds: after.cpuUsageMicroseconds - beforeFootprint.cpuUsageMicroseconds,
          aggregateLoopbackRXBytes: after.loopbackRXBytes - beforeFootprint.loopbackRXBytes },
        elapsedMs: Math.round(performance.now() - started), interruptedTCP: Number(socket.destroyed),
      }));
    }
    if (process.env.FORWARDMAX_MONITORING_SCREENSHOT === "1") {
      const end = performance.now() + 25_000;
      while (performance.now() < end) {
        await get("monitoring.snapshot", { view: "rules", ruleId });
        await wait(1200);
      }
    }
  } finally {
    clearInterval(timer);
    sqliteWatch?.close();
  }
} finally {
  socket?.destroy();
  for (const connection of backgroundSockets) connection.destroy();
  backgroundTarget?.close();
  target.close();
  agent?.kill("SIGTERM");
  fs.closeSync(logfile);
}
