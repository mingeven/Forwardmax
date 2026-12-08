import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createConnection } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { docker, startLab } from "./phase031-lab.mjs";
import { retry } from "./phase031-workload.mjs";

const [image, nodeImage, revision, log] = process.argv.slice(2);
assert.ok(image && nodeImage && /^[0-9a-f]{40}$/.test(revision ?? "") && log);
const evidence = (stage, data = {}) => {
  const record = JSON.stringify({ stage, source: revision, ...data });
  appendFileSync(log, record + "\n");
  console.log(record);
};
const lab = await startLab({
  image, revision, evidence, nodeImage,
  entryArgs: ["--cap-add", "NET_ADMIN", "--sysctl", "net.ipv4.ip_forward=1", "--tmpfs", "/run:mode=0755",
    "-e", "FORWARDMAX_MONITORING_EVIDENCE_FILE=/tmp/port-engines-monitoring.json"],
});
const entry = lab.entry[0];
const target = lab.exit[0];
const password = randomBytes(24).toString("hex");
const admin = { username: "port-engines@fixture.invalid", password };
const origin = "http://" + lab.panelAddress + ":3000";
let cookie = "";
const failures = [];
const offlineOnly = process.env.FORWARDMAX_PORT_TEST_OFFLINE_ONLY === "1";
const maintenanceOnly = process.env.FORWARDMAX_PORT_TEST_MAINTENANCE_ONLY === "1";
const rules = [];
let held;
const timers = new Set();

async function request(route, input, mutation = false) {
  const query = !mutation && input ? "?input=" + encodeURIComponent(JSON.stringify({ json: input })) : "";
  const response = await fetch(origin + "/api/trpc/" + route + query, {
    method: mutation ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    ...(mutation && { body: JSON.stringify({ json: input }) }), signal: AbortSignal.timeout(3500),
  });
  cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? cookie;
  return { code: response.status, body: await response.json() };
}

async function rpc(route, input, mutation = false) {
  const { code, body } = await request(route, input, mutation);
  assert.equal(code, 200, route + ": " + (body.error?.json?.message ?? code));
  return body.result.data.json;
}
const post = (route, input) => rpc(route, input, true);
const row = async rule => (await rpc("monitoring.snapshot", { view: "rules", ruleId: rule.id })).rules.find(item => item.id === rule.id);
const targetStats = async () => {
  const response = await fetch("http://" + target.ip + ":30999/evidence", { signal: AbortSignal.timeout(3000) });
  assert.ok(response.ok);
  return (await response.json())[2];
};
const ledger = async rule => JSON.parse(await docker("exec", lab.panel, "node", "-e", `
  const db = require('better-sqlite3')('/data/forwardx.db', {readonly: true});
  const row = db.prepare('SELECT COALESCE(SUM(c.bytesIn),0) AS rx, COALESCE(SUM(c.bytesOut),0) AS tx FROM forward_rule_traffic_counters c JOIN forward_rules r ON r.id = c.ruleId WHERE (r.id = ? OR r.forwardGroupRuleId = ?)').get(+process.argv[1],+process.argv[1]);
  console.log(JSON.stringify(row));
`, String(rule.id)));
const panelLogin = async () => {
  await retry(() => rpc("setup.status"), 32, 500);
  await post("auth.login", admin);
};

async function socketFor(rule, retries = 18) {
  return retry(() => new Promise((resolve, reject) => {
    const socket = createConnection({ host: entry.ip, port: rule.port, family: 4 });
    const timer = setTimeout(() => socket.destroy(new Error("TCP connect timed out for " + rule.tool)), 1600);
    socket.once("error", err => { clearTimeout(timer); reject(err); });
    socket.once("connect", () => { clearTimeout(timer); socket.on("error", () => {}); resolve(socket); });
  }), retries, 500);
}
async function exchange(socket, payload) {
  let received = Buffer.alloc(0);
  assert.ok(!socket.destroyed, "previous connection is gone");
  await new Promise((resolve, reject) => {
    const done = (err) => {
      socket.off("data", data);
      socket.off("close", closed);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const closed = () => done(new Error("connection closed during echo"));
    const data = chunk => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= payload.length) done();
    };
    const timer = setTimeout(() => done(new Error("timed out waiting for echo")), 1500);
    socket.once("close", closed);
    socket.on("data", data);
    socket.write(payload);
  });
  assert.deepEqual(received, payload);
}

const groupSettings = (tool, name = "Engine " + tool) => ({
  name, groupMode: "port", groupType: "host", forwardType: tool,
  members: [{ memberType: "host", hostId: entry.id }], protocol: "tcp", trafficMultiplier: 100,
});

async function prepare() {
  const status = await retry(() => rpc("setup.status"), 30, 500);
  if (!status.databaseConfigured) await post("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
  await post("setup.createAdmin", { email: admin.username, password, name: "Isolated six-engine bench" });
  await panelLogin();
  await post("system.updateSettings", { forwardProtocols: { nginx: true } });
  const discovery = await post("agentTokens.configureDiscovery", { enabled: true });
  const response = await fetch(origin + "/api/agent/discover", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + discovery.key },
    body: JSON.stringify({ registrationId: randomBytes(32).toString("hex"), hostname: entry.label }),
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok, "real Agent enrollment");
  await lab.startAgent(entry, (await response.json()).token);
  await retry(async () => {
    const host = (await rpc("monitoring.snapshot", { view: "hosts" })).hosts.find(row => row.name === entry.label && row.online);
    assert.ok(host?.id && host.version === "2.2.232");
    entry.id = host.id;
  }, 35, 600);
  await post("agentTokens.configureDiscovery", { enabled: false });
  await post("hosts.update", { id: entry.id, entryIp: entry.ip, tunnelEntryIp: entry.ip });
  await post("monitoring.capacity", { hostId: entry.id, config: { interface: await lab.iface(entry.name, entry.ip) } });
}

async function fingerprint() {
  const totals = await lab.resources();
  let monitoring;
  try { monitoring = JSON.parse(await docker("exec", entry.name, "cat", "/tmp/port-engines-monitoring.json")); } catch {}
  const entryProcesses = totals.processes[entry.name];
  const processes = entryProcesses.filter(p => /forwardx|realm|socat|nginx/.test(p.name));
  assert.ok(processes.some(p => p.name.startsWith("forwardx-agent")), "missing measured Agent");
  return { memory: totals.memory, cpu: totals.cpu, sqlite: totals.sqlite, memoryEvents: totals.memoryEvents,
    control: totals.control[entry.label], panel: totals.processes[lab.panel], processes, monitoring };
}

async function qualify(rule) {
  let socket;
  try {
    socket = await socketFor(rule);
    await exchange(socket, Buffer.from("IPv4 ready\n"));
    const initial = await retry(async () => {
      const sample = await row(rule);
      assert.ok(sample?.status === "baseline" || sample?.status === "fresh", "Agent counter baseline is unavailable");
      return sample;
    }, 80, 1000);
    const before = await fingerprint();
    const receivedBefore = await targetStats();
    let sent = 0;
    let echoed = 0;
    let transferError;
    const started = performance.now();
    const timer = setInterval(() => {
      if (socket.destroyed) return;
      if (!socket.writableNeedDrain) { const payload = Buffer.alloc(32_768, 71); socket.write(payload); sent += payload.length; }
    }, 100);
    timers.add(timer);
    socket.on("data", chunk => { echoed += chunk.length; });
    const readings = [];
    const cycles = rule.tool === "gost" ? 11 : 34;
    const expectedMbps = 32_768 * 8 * 10 / 1_000_000;
    const inRange = value => value >= expectedMbps * 0.77 && value <= expectedMbps * 1.25;
    try {
      for (let i = 0; i < cycles; i++) {
        await wait(2000);
        const sample = await row(rule);
        if (sample) readings.push({ status: sample.status, source: sample.source, rx: sample.rx, tx: sample.tx,
          in: sample.bytesIn, out: sample.bytesOut, at: sample.at, intervalMs: sample.intervalMs });
        if (socket.destroyed) { transferError = "stream terminated"; break; }
        if (i >= 8 && readings.at(-1)?.status === "fresh" && readings.at(-1).at > initial.at
          && [readings.at(-1).rx, readings.at(-1).tx].every(inRange)) break;
      }
    } finally { clearInterval(timer); timers.delete(timer); }
    const elapsedSeconds = (performance.now() - started) / 1000;
    const receivedAfter = await targetStats();
    const after = await fingerprint();
    const counters = await ledger(rule);
    const received = receivedAfter.tcpBytes - receivedBefore.tcpBytes;
    const response = receivedAfter.tcpSent - receivedBefore.tcpSent;
    const newTCP = receivedAfter.tcpAccepted - receivedBefore.tcpAccepted;
    const offeredMbps = received * 8 / (elapsedSeconds * 1_000_000);
    evidence("engine-traffic", { tool: rule.tool, sent, received, response, echoed, elapsedSeconds, offeredMbps,
      newTCP, first: before, last: after, counters, baselineAt: initial.at, readings });
    assert.ok(!transferError && received >= sent * 0.98 && echoed >= response * 0.98,
      transferError ?? "receiver or client byte count did not follow sender");
    if (!readings.some(sample => sample.status === "fresh" && sample.at > initial.at && [sample.rx, sample.tx].every(rate =>
      rate >= offeredMbps * 0.75 && rate <= offeredMbps * 1.25))) {
      const compact = [...new Map(readings.map(r => [r.at, [r.status, r.source, r.intervalMs, r.rx, r.tx]])).values()];
      throw new Error("no aligned rate with " + offeredMbps.toFixed(3) + " Mbps payload; samples=" + JSON.stringify(compact).slice(-260));
    }
    const fresh = [...new Map(readings.filter(sample => sample.status === "fresh" && sample.at > initial.at && sample.in > 0)
      .map(sample => [sample.at, sample])).values()];
    const supported = rule.tool === "gost" ? ["gost-native-v1"] : rule.tool === "iptables" ? ["iptables-v1"]
      : rule.tool === "nftables" ? ["native-nft-v1"] : ["process-nft-v1", "process-iptables-v1"];
    // Each fresh interval is calculated from two distinct raw snapshots. The
    // polling UI may return that interval once or repeat it until the next one.
    assert.ok(fresh.length > 0 && fresh.every(sample => supported.includes(sample.source)),
      "unexpected sampled sources: " + JSON.stringify(fresh.map(({ source, intervalMs }) => ({ source, intervalMs }))));
    assert.ok(fresh.every(sample => sample.in < sent * 1.25 + 65_536), "counter implausibly high");
    assert.ok(counters.rx > 0 && counters.tx > 0, "cumulative ledger must advance");
    const usage = state => Number(state.cpu.match(/^usage_usec\s+(\d+)/m)?.[1]);
    const agent = state => state.processes.find(process => process.name.startsWith("forwardx-agent"));
    const summary = { tool: rule.tool, source: fresh.at(-1).source, received, response, elapsedSeconds, offeredMbps,
      rates: fresh.map(sample => [sample.rx, sample.tx]), ledger: counters,
      agentRSSKiB: agent(after).rssKiB, agentCPUSeconds: agent(after).cpuSeconds - agent(before).cpuSeconds,
      processRSSKiB: after.processes.filter(process => !process.name.startsWith("forwardx-agent")).map(process =>
        [process.name, process.rssKiB]),
      workloadCPUUsec: usage(after) - usage(before), workloadRSSBytes: after.memory, newTCP };
    evidence("engine-summary", summary);
    console.log("::notice title=Six engine traffic::" + JSON.stringify(summary));
    const oom = status => Number(status.match(/^oom_kill\s+(\d+)/m)?.[1]);
    assert.equal(oom(after.memoryEvents), oom(before.memoryEvents), "OOM kill during benchmark");
  } finally { socket?.destroy(); }
}

async function check(name, task) {
  try { await task(); evidence("pass", { name }); }
  catch (error) {
    failures.push(name);
    evidence("fail", { name, message: error.message.slice(0, 350) });
    let detail;
    try { detail = await docker("exec", entry.name, "tail", "-18", "/tmp/phase031-agent.log"); } catch {}
    if (detail) {
      const lines = detail.replace(/[a-f0-9]{32,}/gi, "[redacted]");
      evidence("agent-log-tail", { name, lines });
      if (name === "node-container-restart") {
        console.log("::notice title=Agent recovery diagnostics::" +
          lines.split("\n").filter(line => /failed|loaded|restor|listen|presence/i.test(line)).slice(-4).join(" | "));
      }
    }
  }
}

try {
  await prepare();
  const tools = maintenanceOnly ? ["gost", "realm"] : ["gost", "realm", "nftables", "iptables", "socat", "nginx"];
  for (const [index, tool] of tools.entries()) {
    await check(tool, async () => {
      const group = await post("forwardGroups.create", groupSettings(tool));
      const port = 20_500 + index;
      const rule = await post("rules.create", { name: "Echo " + tool, forwardGroupId: group.id,
        sourcePort: port, targetIp: target.ip, targetPort: 31_002, protocol: "tcp" });
      const concrete = { id: rule.id, groupId: group.id, port, tool };
      rules.push(concrete);
      if (!offlineOnly && !maintenanceOnly) await qualify(concrete);
      if (tool === "gost") held = await socketFor(concrete);
      if (held) await exchange(held, Buffer.from("GOST connection survived " + tool));
    });
  }
  await check("cross-engine-rejected-before-runtime-change", async () => {
    const gost = rules.find(rule => rule.tool === "gost");
    assert.ok(gost);
    assert.ok(held, "missing existing GOST connection from initial setup");
    await exchange(held, Buffer.from("before change"));
    const change = await request("forwardGroups.update", { id: gost.groupId, ...groupSettings("realm", "Engine gost") }, true);
    assert.notEqual(change.code, 200);
    assert.match(change.body.error?.json?.message ?? "", /已有规则/);
    await exchange(held, Buffer.from("after rejected change"));
    assert.equal((await row(gost)).forwardType, "gost");
    evidence("existing-gost-stream-preserved", { code: change.code, qualifiedSwitch: false });
  });
  if (maintenanceOnly) {
    await check("port-tool-change-guards", async () => {
      const [gost, realm] = rules;
      assert.equal(gost.tool, "gost");
      assert.equal(realm.tool, "realm");
      const responses = await Promise.all([
        request("forwardGroups.updateFields", { id: gost.groupId, forwardType: "realm" }, true),
        request("forwardGroups.update", { id: gost.groupId, ...groupSettings("gost"), groupMode: "failover" }, true),
        request("rules.update", { id: gost.id, forwardGroupId: null, forwardType: "realm" }, true),
        request("rules.update", { id: gost.id, forwardGroupId: realm.groupId }, true),
      ]);
      for (const reply of responses) {
        assert.notEqual(reply.code, 200);
        assert.match(reply.body.error?.json?.message ?? "", /已有|脱离/);
      }
      await exchange(held, Buffer.from("unchanged after attempted tool changes"));
    });
    await check("port-tool-maintenance-migration-and-restore", async () => {
      const [, realm] = rules;
      const port = 20542;
      const create = async (groupId, tool) => ({
        ...(await post("rules.create", { name: "Maintenance " + tool, forwardGroupId: groupId,
          sourcePort: port, targetIp: target.ip, targetPort: 31_002, protocol: "tcp" })),
        port, tool,
      });
      const withIPv4Echo = async (rule, payload) => {
        const socket = await socketFor(rule, 26);
        try { await exchange(socket, payload); } finally { socket.destroy(); }
      };
      const waitForRelease = rule => retry(async () => {
        await assert.rejects(socketFor(rule, 1), { code: "ECONNREFUSED" });
      }, 30, 650);
      const counterCheckpoint = async (rule, phase) => {
        const paths = [`port_${rule.port}.rule`, `traffic_${rule.port}.prev`];
        const [owner, baseline] = await Promise.all(paths.map(path =>
          docker("exec", entry.name, "cat", "/var/lib/forwardx-agent/" + path).catch(() => null)));
        const nft = await docker("exec", entry.name, "nft", "list", "table", "inet", "forwardx_traffic").catch(() => "");
        const details = { phase, tool: rule.tool, owner, baseline, ledger: await ledger(rule),
          live: await row(rule), kernel: nft.split("\n").filter(line => line.includes(String(rule.port))) };
        evidence("port-tool-counter-checkpoint", details);
        return details;
      };
      const waitLedger = async (rule, previous, bytes, phase) => {
        try {
          return await retry(async () => {
            const result = await ledger(rule);
            for (const direction of ["rx", "tx"]) {
              const difference = result[direction] - previous[direction];
              assert.ok(difference >= bytes * 0.98 && difference < bytes * 1.2,
                `${phase}: ${rule.tool} cumulative ${direction} measured ${difference} bytes for ${bytes} payload bytes`);
            }
            return result;
          // retry takes seconds. The steady 30 s Agent window and release
          // scheduling need time to publish the next sample and ledger batch.
          }, 50, 1500);
        } catch (error) {
          await counterCheckpoint(rule, phase + "-failure");
          throw error;
        }
      };
      const bytes = 262_144;
      const waitFreshKernelRate = (rule, baseline) => retry(async () => {
        const sample = await row(rule);
        assert.ok(sample?.status === "fresh" && sample.at > baseline.at, "missing post-transfer sample");
        assert.ok(["process-nft-v1", "process-iptables-v1"].includes(sample.source));
        for (const direction of ["rx", "tx"]) {
          const intervalBytes = sample[direction] * sample.intervalMs * 1000 / 8;
          assert.ok(intervalBytes >= bytes * 0.98 && intervalBytes < bytes * 1.2,
            `unexpected ${direction} from ${sample.source}: ${intervalBytes} bytes`);
        }
        return { source: sample.source, intervalMs: sample.intervalMs, rx: sample.rx, tx: sample.tx };
      }, 50, 500);
      const originalGroup = await post("forwardGroups.create", groupSettings("gost", "Original maintenance resource"));
      const original = await create(originalGroup.id, "gost");
      const payload = Buffer.alloc(bytes, 29);
      await withIPv4Echo(original, Buffer.from("original listener"));
      await retry(async () => assert.ok(["baseline", "fresh"].includes((await row(original))?.status)), 32, 600);
      const originalBefore = await ledger(original);
      await withIPv4Echo(original, payload);
      const originalSaved = await waitLedger(original, originalBefore, bytes, "original");
      await withIPv4Echo(realm, Buffer.from("realm staging port"));
      await post("rules.toggle", { id: original.id, isEnabled: false });
      await waitForRelease(original);
      const stoppedEdit = await request("forwardGroups.updateFields", { id: originalGroup.id, forwardType: "realm" }, true);
      assert.notEqual(stoppedEdit.code, 200, "paused rule must still lock the resource tool");
      assert.match(stoppedEdit.body.error?.json?.message ?? "", /已有规则/);
      const replacement = await create(realm.groupId, "realm");
      assert.notEqual(replacement.id, original.id);
      await withIPv4Echo(replacement, Buffer.from("replacement listener"));
      await retry(async () => assert.ok(["baseline", "fresh"].includes((await row(replacement))?.status)), 55, 800);
      assert.deepEqual(await ledger(original), originalSaved, "old history on the original rule");
      const initialReplacement = await counterCheckpoint(replacement, "replacement-before-payload");
      await withIPv4Echo(replacement, payload);
      const [replacementSaved, replacementRate] = await Promise.all([
        waitLedger(replacement, initialReplacement.ledger, bytes, "replacement"),
        waitFreshKernelRate(replacement, initialReplacement.live),
      ]);
      await post("rules.restart", { id: replacement.id });
      await withIPv4Echo(replacement, Buffer.from("same-engine restart"));
      await counterCheckpoint(replacement, "replacement-after-restart");
      await withIPv4Echo(replacement, payload);
      const replacementRestarted = await waitLedger(replacement, replacementSaved, bytes, "replacement-restart");
      await post("rules.toggle", { id: replacement.id, isEnabled: false });
      await waitForRelease(replacement);
      await post("rules.toggle", { id: original.id, isEnabled: true });
      await withIPv4Echo(original, Buffer.from("original rule restored"));
      const originalRestored = await ledger(original);
      assert.ok(originalRestored.rx >= originalSaved.rx && originalRestored.tx >= originalSaved.tx);
      assert.ok((await ledger(replacement)).rx >= replacementRestarted.rx, "replacement history preserved");
      await exchange(held, Buffer.from("same GOST connection after migration and restoration"));
      evidence("port-tool-maintenance", { port, bytes, original, originalSaved, originalRestored,
        replacement, replacementSaved, replacementRate, replacementRestarted });
    });
  }
  if (!maintenanceOnly) await check("panel-offline", async () => {
    assert.equal(rules.length, 6);
    assert.ok(held);
    if (offlineOnly) {
      await Promise.all(rules.map(rule => retry(async () => {
        const sample = await row(rule);
        assert.ok(["baseline", "fresh"].includes(sample?.status), "monitoring baseline missing for " + rule.tool);
      }, 60, 1000)));
    }
    const before = await Promise.all(rules.map(ledger));
    await docker("stop", "--time", "2", lab.panel);
    const bytes = 524_288;
    try {
      await assert.rejects(fetch(origin + "/api/database-health", { signal: AbortSignal.timeout(1200) }));
      await exchange(held, Buffer.alloc(bytes, 17));
      for (const rule of rules.filter(rule => rule.tool !== "gost")) {
        const socket = await socketFor(rule);
        try { await exchange(socket, Buffer.alloc(bytes, 19)); } finally { socket.destroy(); }
      }
    } finally {
      await docker("start", lab.panel);
      await panelLogin();
    }
    const started = performance.now();
    let latest = [];
    try {
      await retry(async () => {
        latest = await Promise.all(rules.map(ledger));
        latest.forEach((item, i) => {
          assert.ok(item.rx - before[i].rx >= bytes * 0.98 && item.tx - before[i].tx >= bytes * 0.98,
            rules[i].tool + " did not recover offline bytes");
        });
      // The failed delivery may leave one committed snapshot in Agent's
      // persistent retry queue. Allow that replay and the next normal
      // accounting window without changing the Agent batching policy.
      }, 22, 5000);
    } finally {
      const waitedSeconds = (performance.now() - started) / 1000;
      const samples = latest.map((item, i) => ({
        tool: rules[i].tool, rx: item.rx - before[i].rx, tx: item.tx - before[i].tx,
      }));
      evidence("offline-forwarding-and-ledger", { payloadBytesEachDirection: bytes, before, after: latest, waitedSeconds, samples });
      console.log("::notice title=Offline ledger evidence::" + JSON.stringify({ bytes, waitedSeconds, samples }));
    }
    if (offlineOnly) {
      latest.forEach((item, i) => {
        assert.ok(item.rx - before[i].rx < bytes * 1.2 && item.tx - before[i].tx < bytes * 1.2,
          rules[i].tool + " exceeded fixture allowance for packet overhead and probes");
      });
    }
  });
  if (!offlineOnly && !maintenanceOnly) await check("node-container-restart", async () => {
    assert.equal(rules.length, 6);
    const before = await Promise.all(rules.map(ledger));
    held?.destroy();
    await docker("restart", "--time", "2", entry.name);
    await docker("exec", entry.name, "test", "!", "-e", "/run/forwardx-runtime.pid");
    await docker("exec", "-d", entry.name, "sh", "-c", "exec /app/dist/agent/forwardx-agent-linux-amd64 -config /tmp/phase031-agent.json >>/tmp/phase031-agent.log 2>&1");
    evidence("node-container-ip-after-restart", { ipv4: entry.ip, interface: await lab.iface(entry.name, entry.ip) });
    for (const rule of rules) {
      const socket = await socketFor(rule, 100);
      try { await exchange(socket, Buffer.from("establish recovery baseline")); } finally { socket.destroy(); }
    }
    // Let the existing Agent record a baseline for the restarted counters.
    // This is the accounting window, not a simulated traffic result.
    await wait(32_000);
    for (const rule of rules) {
      const socket = await socketFor(rule);
      try { await exchange(socket, Buffer.alloc(524_288, 23)); } finally { socket.destroy(); }
    }
    const after = await retry(async () => {
      const snapshot = await Promise.all(rules.map(ledger));
      snapshot.forEach((item, i) => assert.ok(item.rx - before[i].rx >= 524_288 * 0.98
        && item.tx - before[i].tx >= 524_288 * 0.98, rules[i].tool + " recovery ledger"));
      return snapshot;
    }, 40, 1000);
    evidence("node-container-restart-ledger", { before, after });
  });
  assert.deepEqual(failures, []);
} finally {
  for (const timer of timers) clearInterval(timer);
  held?.destroy();
  await lab.cleanup();
}
