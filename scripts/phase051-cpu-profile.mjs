import assert from "node:assert/strict";
import { createShadowChecks } from "./phase04-shadow.mjs";
import { exerciseExitExecution } from "./exit-execution-acceptance.mjs";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { docker, startLab } from "./phase031-lab.mjs";
import { createWorkload, retry, roundTripUDP } from "./phase031-workload.mjs";

const [image, revision, logFile] = process.argv.slice(2);
assert.match(revision ?? "", /^[0-9a-f]{40}$/);
assert.ok(image && logFile, "usage: node scripts/test-phase031-acceptance.mjs IMAGE SOURCE_SHA EVIDENCE.jsonl");
fs.writeFileSync(logFile, "", { flag: "wx", mode: 0o600 });

function evidence(stage, details) {
  fs.appendFileSync(logFile, JSON.stringify({ stage, at: new Date().toISOString(), ...details }) + "\n");
  console.log(stage);
}

const names = ["gost-native-v1", "fxp-entry-v1", "guard-native-v1"];
const count = 120;
const soakSeconds = 3600;
const rules = [];
const admin = { username: "phase031@fixture.invalid", password: randomBytes(24).toString("hex") };
let lab;
let workload;
let cookie = "";
let shadow;
let exitDeviceGroupId;
let exitExecution;

async function rpc(route, json, method = "GET") {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const options = { headers, method, signal: AbortSignal.timeout(10_000) };
  if (method === "POST") options.body = JSON.stringify({ json });
  const query = method === "GET" && json ? "?input=" + encodeURIComponent(JSON.stringify({ json })) : "";
  const response = await fetch("http://" + lab.panelAddress + ":3000/api/trpc/" + route + query, options);
  const body = await response.json();
  const detail = /^(hosts|tunnels|rules|monitoring|smartBalancing)\./.test(route) ? body.error?.json?.message : undefined;
  assert.ok(response.ok, route + " HTTP " + response.status + (detail ? " " + detail.slice(0, 240) : ""));
  const session = response.headers.get("set-cookie");
  if (session) cookie = session.split(";", 1)[0];
  return body.result.data.json;
}

const post = (route, json) => rpc(route, json, "POST");
const snapshot = ruleId => rpc("monitoring.snapshot", { view: "rules", ...(ruleId ? { ruleId } : {}) });
const eventRows = async () => (await rpc("monitoring.events", { page: 0 })).rows;

async function readings() {
  return Promise.all(lab.exit.map(async node => {
    const response = await fetch("http://" + node.ip + ":30999/evidence", { signal: AbortSignal.timeout(3000) });
    assert.ok(response.ok);
    return response.json();
  }));
}

async function prepare() {
  const status = await retry(() => rpc("setup.status"), 60);
  assert.equal(status.hasAdmin, false);
  if (!status.databaseConfigured) await post("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
  await post("setup.createAdmin", { email: admin.username, password: admin.password, name: "Phase 03.1 fixture" });
  await post("auth.login", admin);
  assert.ok(cookie);
  const discovery = await post("agentTokens.configureDiscovery", { enabled: true });
  let exitDiscovery;
  if (process.env.FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE === "1") {
    ({ id: exitDeviceGroupId } = await post("hosts.createHostGroup", { name: "Fixture exit devices", hostIds: [] }));
    exitDiscovery = await post("agentTokens.configureDiscovery", { enabled: true, exitGroupId: exitDeviceGroupId });
  }
  for (const node of lab.nodes) {
    const scoped = exitDiscovery && node.role === "exit";
    const response = await fetch("http://" + lab.panelAddress + ":3000/api/agent/discover", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + (scoped ? exitDiscovery.key : discovery.key) },
      body: JSON.stringify({ registrationId: randomBytes(32).toString("hex"), hostname: node.label, ...(scoped ? { exitGroupId: exitDeviceGroupId } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(response.ok, "fixture Agent enrollment");
    const { token } = await response.json();
    await lab.startAgent(node, token);
  }
  await retry(async () => {
    const { hosts } = await rpc("monitoring.snapshot", { view: "hosts" });
    for (const node of lab.nodes) {
      const host = hosts.find(row => row.name === node.label && row.online);
      assert.ok(host, "waiting for fixture " + node.label);
      node.id = host.id;
    }
  }, 60);
  await post("agentTokens.configureDiscovery", { enabled: false });
  if (exitDiscovery) {
    await post("agentTokens.configureDiscovery", { enabled: false, exitGroupId: exitDeviceGroupId });
    const group = (await rpc("hosts.hostGroups")).find(row => row.id === exitDeviceGroupId);
    assert.deepEqual([...group.hostIds].sort(), lab.exit.map(node => node.id).sort());
    evidence("scoped-exit-enrollment", { groupId: exitDeviceGroupId, hosts: group.hostIds });
  }
  for (const node of lab.nodes) {
    // The fixture receiver uses 30999 and 31000–31120 outside the panel's
    // inventory. Give the real allocator a disjoint pool for exit listeners.
    const portRange = node.role === "exit" ? { portRangeStart: 17_800, portRangeEnd: 17_999 } : {};
    await post("hosts.update", { id: node.id, entryIp: node.ip, tunnelEntryIp: node.ip, ...portRange });
  }
  const tunnels = new Map();
  for (const entry of lab.entry) {
    for (const exit of lab.exit) {
      const listenPort = 17_800 + tunnels.size;
      const tunnel = await post("tunnels.create", {
        name: entry.label + "-" + exit.label, mode: "forwardx", forwardxVersion: "v1",
        entryHostId: entry.id, exitHostId: exit.id, networkType: "private", connectHost: exit.ip, listenPort,
      });
      assert.ok(Number(tunnel.id) > 0);
      assert.equal(Number(tunnel.listenPort), listenPort);
      tunnels.set(entry.id + ":" + exit.id, Number(tunnel.id));
      exit.tunnelIds ??= new Map();
      exit.tunnelIds.set(entry.id, Number(tunnel.id));
      exit.tunnelPorts ??= new Map();
      exit.tunnelPorts.set(entry.id, Number(tunnel.listenPort));
    }
  }

  const paused = [];
  try {
    for (const node of lab.nodes) {
      await lab.agentSignal(node, "STOP");
      paused.push(node);
    }
    for (let index = 0; index < count; index++) {
      const entry = lab.entry[index % 2];
      const exitIndex = Math.floor(index / 2) % 2;
      const exit = lab.exit[exitIndex];
      const source = names[index % names.length];
      const sourcePort = 20_000 + index;
      const targetPort = 31_000 + index;
      const rule = await post("rules.create", {
        hostId: entry.id, name: "Phase031-" + index, protocol: "both", sourcePort, targetPort, targetIp: exit.ip,
        forwardType: source === names[2] ? "iptables" : "gost",
        ...(source === names[1] ? { tunnelId: tunnels.get(entry.id + ":" + exit.id) } : {}),
        ...(source === names[2] ? { rateLimitMbps: 100 } : {}),
      });
      assert.ok(Number(rule.id) > 0);
      rules.push({ id: Number(rule.id), index, sourcePort, targetPort, source, entry, exit, exitIndex });
    }
  } finally {
    await Promise.all(paused.map(node => lab.agentSignal(node, "CONT")));
  }
  for (const rule of rules.slice(0, 24)) {
    const businessId = await post("monitoring.saveBusiness", {
      name: "Fixture stream " + rule.index, code: "PHASE031-" + rule.index, studio: "Isolated fixture", notes: "",
      normalMbps: 7, peakMbps: 12, enabled: true, priority: 5, ruleIds: [rule.id],
    });
    await post("monitoring.markBusiness", { businessId, type: "live_started" });
  }
  evidence("configured", { hosts: lab.nodes.map(({ label, id, ctrl, ip }) => ({ label, id, ctrl, ip })),
    rules: rules.map(row => ({ id: row.id, source: row.source, entry: row.entry.id, exit: row.exit.id, sourcePort: row.sourcePort, targetPort: row.targetPort })) });
}

function sentAndReceived(row) {
  return [row.tcpBytes + row.udpBytes, row.tcpSent + row.udpSent];
}

function requireRule(row, rule) {
  assert.ok(row?.status === "fresh", "fresh sample required for " + rule.id + " (" + (row?.status ?? "absent") + ")");
  assert.equal(row.accountingHostId, rule.entry.id);
  assert.equal(row.observedInstance, rule.id);
  assert.equal(row.source, rule.source);
  assert.ok(row.currentTCP > 0, "attributable TCP count for " + rule.id);
  return row;
}

async function verifyAccounting() {
  for (const rule of rules) await retry(() => workload.open(rule, 0.6), 40);
  for (const rule of rules) {
    const started = performance.now();
    await retry(() => roundTripUDP(rule, lab.clientAddress), 45);
    if (performance.now() - started >= 1000) {
      evidence("delayed-udp-readiness", { ruleId: rule.id, source: rule.source, elapsedMs: performance.now() - started });
    }
  }
  evidence("tcp-udp-reachable", { count: rules.length, exits: await readings() });
  let latest;
  const started = performance.now();
  let nextProgress = 0;
  let nextUDPProbe = 20;
  const expectedSource = new Map(rules.map(rule => [rule.id, rule.source]));
  const summarize = snapshot => {
    const summary = {};
    for (const row of snapshot.rules) {
      const source = expectedSource.get(row.id);
      const key = source + "/" + row.status;
      summary[key] = (summary[key] ?? 0) + 1;
    }
    return summary;
  };
  const active = await retry(async () => {
    const elapsed = (performance.now() - started) / 1000;
    if (elapsed >= nextUDPProbe) {
      // Keep real UDP traffic in the test window while the rule samples settle.
      // An expired association may accurately report zero despite an earlier echo.
      for (const rule of rules) {
        if (rule.source !== names[0]) await roundTripUDP(rule, lab.clientAddress);
      }
      nextUDPProbe = elapsed + 20;
    }
    latest = await snapshot();
    const rows = latest.rules;
    if (elapsed >= nextProgress) {
      evidence("accounting-readiness", { elapsed, coverage: summarize(latest), totals: latest.totals });
      nextProgress += 15;
    }
    for (const rule of rules) {
      const row = requireRule(rows.find(sample => sample.id === rule.id), rule);
      assert.deepEqual(row.observedBoundaries.map(({ hostId, instanceId }) => ({ hostId, instanceId })),
        [{ hostId: rule.entry.id, instanceId: rule.id }]);
      if (rule.source === names[0]) assert.equal(row.currentUDP, null);
      else assert.ok(row.currentUDP > 0, "provider UDP associations for " + rule.id);
      assert.ok(row.clientTCP?.sockets > 0 && row.clientTCP.rttMs >= 0 && Number.isInteger(row.clientTCP.retransmits),
        "rule-owned TCP quality for " + rule.id);
      if (rule.source !== names[0]) {
        assert.ok(row.observedTCPPeers.some(peer => peer.address.split(":")[0] === rule.exit.ip),
          "observed next hop for " + rule.id);
      }
    }
    return rows;
  }, 150).catch(async error => {
    if (!latest) throw error;
    const coverage = summarize(latest);
    const hostView = await rpc("monitoring.snapshot", { view: "hosts" }).catch(() => ({ hosts: [] }));
    const registered = hostView.hosts.map(({ id, online, status, at }) => ({ id, online, status, at }));
    evidence("accounting-snapshot-on-failure", { rules: latest.rules, hosts: registered, coverage, totals: latest.totals });
    throw new Error(error.message + "; rule coverage " + JSON.stringify(coverage) + "; host monitoring " +
      JSON.stringify(registered.map(({ id, online, status }) => [id, online, status])), { cause: error });
  });
  evidence("active-paths", { rules: active });
  for (const rule of rules) workload.setRate(rule.id, 0);
  await wait(7000);
  const sinks = await readings();
  const comparison = await retry(async () => {
    const { rules: rows } = await snapshot();
    return rules.map(rule => {
      const row = requireRule(rows.find(sample => sample.id === rule.id), rule);
      const sink = sinks[rule.exitIndex][rule.index];
      const wrong = sinks[1 - rule.exitIndex][rule.index];
      assert.deepEqual(sentAndReceived(wrong), [0, 0], "leakage to unselected exit for " + rule.id);
      assert.ok(sink.tcpAccepted > 0 && sink.udpBytes > 0);
      assert.deepEqual(sink.peers, [rule.source === names[1] ? rule.exit.ip : rule.entry.ip]);
      const expected = sentAndReceived(sink);
      const measured = [row.bytesIn, row.bytesOut];
      for (const [index, bytes] of expected.entries()) {
        assert.ok(Number.isSafeInteger(measured[index]) && measured[index] > 0);
        assert.ok(Math.abs(measured[index] - bytes) <= Math.max(16, bytes * 0.05),
          "rule " + rule.id + " direction " + index + " measured " + measured[index] + " expected " + bytes);
      }
      return { ruleId: rule.id, source: rule.source, entry: rule.entry.id, exit: rule.exit.id, sink, measured, expected };
    });
  }, 30);
  evidence("independent-counters", { rules: comparison });
}

function sameConnections(earlier) {
  const current = workload.snapshot();
  assert.equal(current.length, earlier.length);
  for (const [index, row] of current.entries()) {
    const old = earlier[index];
    assert.equal(row.ruleId, old.ruleId);
    assert.ok(row.alive && row.interrupted === 0, "original TCP socket was interrupted for rule " + row.ruleId);
    assert.ok(row.received > old.received && row.sent > old.sent, "original socket is not advancing for rule " + row.ruleId);
  }
  return current;
}

async function soak() {
  await post("auth.logout", {});
  cookie = "";
  await wait(10_000);
  const started = performance.now();
  const sentinel = rules[2];
  const before = workload.snapshot();
  const initial = await readings();
  let burstAt;
  let burstBytes;
  let panelRestarted = false;
  let agentReconnected = false;
  let burstEnded = false;
  let shadowFailureChecked = false;
  let nextExitCheck = 0;
  let next = 0;
  while (performance.now() - started < soakSeconds * 1000) {
    const elapsed = (performance.now() - started) / 1000;
    if (!burstAt && elapsed >= 120) {
      burstBytes = (await readings())[sentinel.exitIndex][sentinel.index].tcpBytes;
      burstAt = Date.now();
      workload.setRate(sentinel.id, 12);
      evidence("burst-start", { ruleId: sentinel.id, elapsed, fromMbps: 7, toMbps: 12, atMilliseconds: burstAt });
    }
    if (burstAt && !burstEnded && elapsed >= 158) {
      const bytes = (await readings())[sentinel.exitIndex][sentinel.index].tcpBytes - burstBytes;
      const peakMbps = bytes * 8 / (Date.now() - burstAt) / 1000;
      workload.setRate(sentinel.id, 7);
      evidence("burst-end", { ruleId: sentinel.id, bytes, peakMbps });
      assert.ok(peakMbps >= 11.1 && peakMbps <= 12.95, "real exit-side peak must reach 12 Mbps");
      burstEnded = true;
    }
    if (!panelRestarted && elapsed >= 300) {
      const streams = workload.snapshot();
      await docker("restart", lab.panel);
      await retry(() => rpc("setup.status"), 45);
      await retry(() => sameConnections(streams), 5);
      evidence("panel-restart", { streams: sameConnections(streams) });
      panelRestarted = true;
    }
    if (!agentReconnected && elapsed >= 600) {
      await lab.reconnect(lab.entry[1], async () => {
        const streams = workload.snapshot();
        if (shadow) await shadow.checkOffline(lab.entry[1].id);
        else await wait(20_000);
        evidence("control-disconnected", { hostId: lab.entry[1].id, streams: sameConnections(streams) });
      });
      await shadow?.checkAgentRecovery(lab.entry[1].id);
      agentReconnected = true;
    }
    if (shadow && !shadowFailureChecked && elapsed >= 900) {
      const streams = workload.snapshot();
      await shadow.checkFailure();
      sameConnections(streams);
      shadowFailureChecked = true;
    }
    if (elapsed >= next) {
      evidence("soak-sample", { elapsed, streams: workload.snapshot(), resources: await lab.resources(), exits: await readings() });
      next += 30;
    }
    if (exitExecution && elapsed >= nextExitCheck) {
      const original = workload.snapshot();
      let attempts = 0;
      const assignment = await retry(() => {
        attempts++;
        return exitExecution.verifyNewConnections();
      }, 25);
      const held = await retry(() => sameConnections(original), 5, 100);
      evidence("soak-exit-execution", { elapsed, attempts, assignment, held });
      nextExitCheck += 60;
    }
    await wait(1000);
  }
  assert.ok(panelRestarted && agentReconnected && burstEnded);
  sameConnections(before);
  const elapsed = (performance.now() - started) / 1000;
  const final = await readings();
  const mbps = rules.slice(0, 24).map(rule => {
    const bytes = final[rule.exitIndex][rule.index].tcpBytes - initial[rule.exitIndex][rule.index].tcpBytes;
    return bytes * 8 / elapsed / 1_000_000;
  });
  assert.ok(mbps.every(value => value >= 6.3 && value <= 7.7), "original streams must sustain approximately 7 Mbps");
  assert.ok(elapsed >= soakSeconds);
  evidence("soak-window-complete", { elapsed, mbps, uninterruptedTCP: before.length });
  await post("auth.login", admin);
  const events = await eventRows();
  const burst = events.find(event => event.ruleId === sentinel.id && event.type === "bandwidth_burst" &&
    Number(event.createdAt) >= Math.floor(burstAt / 1000));
  assert.ok(burst, "unattended burst must be persisted");
  assert.ok(!events.some(event => event.ruleId === sentinel.id && event.type === "tcp_congestion" &&
    Number(event.createdAt) >= Math.floor(burstAt / 1000)), "healthy burst must not be classified as congestion");
  const finalResources = await lab.resources();
  assert.match(finalResources.memoryEvents, /^oom_kill 0$/m);
  evidence("soak-final-route-check", { elapsed, exits: exitExecution?.rules.length ?? 0 });
  const exitAssignment = await exitExecution?.verifyNewConnections();
  await retry(async () => {
    const { rules: rows } = await snapshot();
    for (const rule of rules.slice(0, 24)) requireRule(rows.find(row => row.id === rule.id), rule);
  }, 45);
  evidence("soak-complete", { elapsed, mbps, burst, resources: finalResources, exitAssignment, interruptedTCP: 0 });
}

async function soakLowLoad24Hours() {
  assert.equal(process.env.FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE, "1", "24-hour run includes the exit qualification fixture");
  for (const rule of rules.slice(0, 24)) workload.close(rule.id);
  for (const rule of [rules[0], rules[2]]) await workload.open(rule, 0.25);
  await post("auth.logout", {});
  cookie = "";
  const baseline = workload.snapshot();
  const started = performance.now();
  let previous = baseline;
  let nextExitCheck = 0;
  do {
    await wait(60_000);
    previous = sameConnections(previous);
    const elapsed = (performance.now() - started) / 1000;
    const resources = await lab.resources();
    assert.match(resources.memoryEvents, /^oom_kill 0$/m);
    evidence("low-load-sample", { elapsed, streams: previous, resources });
    if (elapsed >= nextExitCheck) {
      evidence("low-load-exit-execution", { elapsed, assignment: await exitExecution.verifyNewConnections() });
      nextExitCheck += 60;
    }
  } while (performance.now() - started < 86_400_000);
  evidence("low-load-complete", { elapsed: (performance.now() - started) / 1000,
    streams: sameConnections(baseline), exitAssignment: await exitExecution.verifyNewConnections(), interruptedTCP: 0 });
  await post("auth.login", admin);
}

async function verifyCongestion() {
  const rule = rules[2];
  const device = await lab.iface(rule.entry.name, rule.entry.ip);
  const tc = (...args) => lab.namespace(rule.entry.name, "tc", ...args);
  const trials = [];
  for (const expected of [false, true, false, true]) {
    await retry(async () => {
      const row = requireRule((await snapshot(rule.id)).rules[0], rule);
      assert.ok(row.clientTCP?.sockets > 0 && row.clientTCP.rttMs >= 0);
      assert.ok(!row.congestion && !row.congestionWarning);
      assert.ok(row.rx >= 6.3 && row.tx >= 6.3, "unshaped netem baseline must sustain the stream");
    }, 65);
    // Exceed the detector recovery cooldown before a new positive trial.
    if (trials.some(row => row.expected)) await wait(32_000);
    const profile = expected ? ["delay", "180ms", "30ms", "loss", "4%", "rate", "2mbit", "limit", "1000"]
      : ["delay", "12ms", "2ms", "rate", "30mbit", "limit", "1000"];
    await tc("qdisc", "add", "dev", device, "root", "handle", "1:", "prio", "bands", "3",
      "priomap", ...Array(16).fill("0"));
    let started;
    let warningMs = null;
    let detectionMs = null;
    const measurements = [];
    try {
      await tc("qdisc", "add", "dev", device, "parent", "1:3", "handle", "30:", "netem", ...profile);
      await tc("filter", "add", "dev", device, "parent", "1:", "protocol", "ip", "prio", "1", "u32",
        "match", "ip", "sport", String(rule.sourcePort), "0xffff", "match", "ip", "dst", lab.clientAddress + "/32", "flowid", "1:3");
      started = Date.now();
      while (Date.now() - started < 40_000) {
        const row = (await snapshot(rule.id)).rules[0];
        const elapsed = Date.now() - started;
        measurements.push({ elapsed, status: row.status, at: row.at, rx: row.rx, tx: row.tx,
          clientTCP: row.clientTCP, warning: row.congestionWarning, congestion: row.congestion, udp: row.currentUDP });
        if (row.congestionWarning && warningMs === null) warningMs = elapsed;
        if (row.congestion && detectionMs === null) detectionMs = elapsed;
        await wait(250);
      }
      const qdisc = JSON.parse(await tc("-s", "-j", "qdisc", "show", "dev", device));
      evidence("netem-qdisc", { device, expected, qdisc });
      const observed = qdisc.find(row => row.kind === "netem" && row.handle === "30:");
      assert.ok(observed?.packets > 0, "the real stream must traverse the fault queue");
      if (expected) assert.ok(observed.drops > 0, "loss must affect real packets");
    } finally {
      await tc("qdisc", "del", "dev", device, "root");
      evidence("netem-trial", { ruleId: rule.id, expected, profile, started, warningMs, detectionMs, measurements });
    }
    trials.push({ expected, detected: detectionMs !== null, warningMs, detectionMs });
    if (expected) {
      assert.ok(measurements.some(row => row.clientTCP?.retransmits > 0 && row.clientTCP.rttMs > 0),
        "genuine rule-owned TCP retransmissions and RTT must be measured");
      assert.ok(measurements.some(row => row.clientTCP?.sendQueueBytes > 0),
        "genuine rule-owned send queue must be measured");
    }
  }
  const outcomes = { truePositive: 0, trueNegative: 0, falsePositive: 0, falseNegative: 0 };
  for (const trial of trials) {
    const field = trial.detected ? (trial.expected ? "truePositive" : "falsePositive")
      : (trial.expected ? "falseNegative" : "trueNegative");
    outcomes[field]++;
  }
  evidence("netem-classification", { ...outcomes, trials,
    accuracy: (outcomes.truePositive + outcomes.trueNegative) / trials.length,
    falsePositiveRate: outcomes.falsePositive / trials.filter(row => !row.expected).length });
  assert.deepEqual(outcomes, { truePositive: 2, trueNegative: 2, falsePositive: 0, falseNegative: 0 });
  assert.ok(trials.filter(row => row.expected).every(row => row.warningMs <= 3000 && row.warningMs !== null),
    "fast warning target is 3 seconds from injection");
  assert.ok(trials.filter(row => row.expected).every(row => row.detectionMs <= 12_000),
    "persistent confirmation within 12 seconds of injection");
}

async function verifyChange() {
  const rule = rules[24];
  const survivor = rules[6];
  assert.equal(rule.source, survivor.source);
  assert.equal(rule.entry.id, survivor.entry.id);
  assert.notEqual(rule.exit.id, survivor.exit.id);
  for (const active of rules.slice(0, 24)) if (active.id !== survivor.id) workload.close(active.id);
  await workload.open(rule, 2);
  await retry(async () => {
    requireRule((await snapshot(rule.id)).rules[0], rule);
    const exits = await readings();
    assert.ok(exits[rule.exitIndex][rule.index].tcpAccepted >= 2);
  }, 30);

  const device = await lab.iface(rule.exit.name, rule.exit.ip);
  let before;
  let after;
  let survivorBefore;
  const link = state => lab.namespace(rule.exit.name, "ip", "link", "set", "dev", device, state);
  await link("down");
  try {
    await wait(3000);
    [survivorBefore, before] = workload.snapshot();
    await wait(15_000);
    const [unaffected, affected] = workload.snapshot();
    assert.ok(unaffected.alive && unaffected.received > survivorBefore.received);
    survivorBefore = unaffected;
    after = affected;
    assert.equal(after.received, before.received, "isolated exit outage must halt the affected data path");
    const stopped = (await snapshot(rule.id)).rules[0];
    const moving = requireRule((await snapshot(survivor.id)).rules[0], survivor);
    evidence("data-link-outage", { exit: rule.exit.id, ruleId: rule.id, before, after, unaffected: survivorBefore, stopped, moving });
    assert.ok(stopped.status === "fresh" ? stopped.tx === 0 : stopped.tx === null,
      "no downstream payload can arrive from the disconnected exit");
    assert.ok(moving.rx > 0, "monitoring must still show traffic to the other exit");
  } finally {
    await link("up");
  }
  await retry(async () => {
    const [current, affected] = workload.snapshot();
    assert.ok(current.alive && current.received > survivorBefore.received);
    if (affected.alive) assert.ok(affected.received > after.received);
    else {
      workload.close(rule.id);
      await workload.open(rule, 2);
    }
    requireRule((await snapshot(rule.id)).rules[0], rule);
  }, 45);
  evidence("data-link-recovered", { ruleId: rule.id, streams: workload.snapshot() });

  workload.close(rule.id);
  const destination = lab.exit[1 - rule.exitIndex];
  const prior = await readings();
  const [unaffected] = workload.snapshot();
  await post("rules.update", { id: rule.id, targetIp: destination.ip });
  await retry(async () => {
    const row = (await snapshot(rule.id)).rules[0];
    assert.equal(row.target, destination.ip);
    await roundTripUDP(rule, lab.clientAddress);
    const observed = await readings();
    assert.ok(observed[1 - rule.exitIndex][rule.index].udpBytes > prior[1 - rule.exitIndex][rule.index].udpBytes);
  }, 45);
  await workload.open(rule, 2);
  const updated = await retry(async () => {
    const measured = await readings();
    assert.ok(measured[1 - rule.exitIndex][rule.index].tcpBytes > prior[1 - rule.exitIndex][rule.index].tcpBytes);
    const row = requireRule((await snapshot(rule.id)).rules[0], rule);
    assert.equal(row.target, destination.ip);
    assert.equal(measured[rule.exitIndex][rule.index].tcpBytes, prior[rule.exitIndex][rule.index].tcpBytes);
    return { row, oldExit: measured[rule.exitIndex][rule.index], newExit: measured[1 - rule.exitIndex][rule.index] };
  }, 45);
  const [stillConnected] = workload.snapshot();
  assert.ok(stillConnected.alive && stillConnected.received > unaffected.received);
  evidence("manual-route-change", { ruleId: rule.id, oldExitId: rule.exit.id, newExitId: destination.id, updated, stillConnected });
}

async function profileAgentCPU() {
  await verifyAccounting();
  for (const rule of rules) workload.close(rule.id);
  for (const rule of rules.slice(0, 24)) await retry(() => workload.open(rule, 7), 40);
  exitExecution = await exerciseExitExecution({ lab, exitDeviceGroupId, rpc, post, snapshot, readings, evidence });
  for (const rule of exitExecution.rules) await workload.open(rule, 1);
  await post("auth.logout", {});
  cookie = "";
  await wait(25_000);
  const beginning = workload.snapshot();
  const begun = performance.now();
  for (let index = 0; index <= 8; index++) {
    if (index > 0) await wait(20_000);
    evidence("profile-sample", { elapsed: (performance.now() - begun) / 1000,
      workloads: workload.snapshot(), resources: await lab.resources() });
  }
  sameConnections(beginning);
  await post("auth.login", admin);
  await exitExecution.disable();
  evidence("profile-only", { source: revision, elapsed: (performance.now() - begun) / 1000,
    connections: beginning.length });
}

let stage = "preflight";
try {
  lab = await startLab({ image, revision, evidence });
  workload = createWorkload(lab.clientAddress);
  stage = "enrollment";
  await prepare();
  if (process.env.FORWARDMAX_PHASE051_PROFILE === "1") {
    stage = "same-runner-cpu-profile";
    await profileAgentCPU();
  } else {
  stage = "accounting";
  await verifyAccounting();
  for (const rule of rules) workload.close(rule.id);
  stage = "path-change";
  await workload.open(rules[6], 7);
  await verifyChange();
  workload.close(rules[6].id);
  workload.close(rules[24].id);
  for (const rule of rules.slice(0, 24)) await workload.open(rule, 7);
  stage = "netem";
  await verifyCongestion();
  if (process.env.FORWARDMAX_PHASE04_SHADOW === "1") {
    stage = "shadow-prepare";
    const original = workload.snapshot();
    shadow = createShadowChecks({ lab, rules, rpc, post, evidence });
    await shadow.configure();
    sameConnections(original);
  }
  if (exitDeviceGroupId) {
    stage = "exit-execution";
    const original = workload.snapshot();
    exitExecution = await exerciseExitExecution({ lab, exitDeviceGroupId, rpc, post, snapshot, readings, evidence });
    sameConnections(original);
    for (const rule of exitExecution.rules) await workload.open(rule, 1);
  }
  stage = "soak";
  await soak();
  await shadow?.finish();
  if (process.env.FORWARDMAX_EXIT_LOWLOAD_24H === "1") {
    stage = "low-load-24h";
    await soakLowLoad24Hours();
  }
  await exitExecution?.disable();
  evidence("result", { result: "passed", source: revision });
  }
} catch (error) {
  evidence("result", { result: "failed", check: stage, error: error.message, source: revision });
  throw error;
} finally {
  workload?.stop();
  await lab?.cleanup();
}
