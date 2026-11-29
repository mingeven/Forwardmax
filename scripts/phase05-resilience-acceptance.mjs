import assert from "node:assert/strict";
import { docker } from "./phase031-lab.mjs";
import { retry } from "./phase031-workload.mjs";

const controlReader = `
const http = require("node:http");
const request = http.get({socketPath:process.argv[1],path:"/tcp-exit-faults"}, response => {
  if (response.statusCode !== 200) process.exitCode = 1;
  response.pipe(process.stdout);
});
request.setTimeout(1500, () => request.destroy());
`;
const signalFixture = `
const fs = require("node:fs");
const [path, signal] = process.argv.slice(1);
if (!/^\\/run\\/forwardx-agent\\/fxp-exit-[0-9]+-0-[0-9]+\\.json$/.test(path) || !["SIGSTOP","SIGCONT"].includes(signal)) process.exit(2);
const matches = [];
for (const pid of fs.readdirSync("/proc").filter(entry => /^[0-9]+$/.test(entry))) {
  try {
    const args = fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0");
    if (args[0].includes("/forwardx-fxp") && args[1] === "-config" && args[2] === path) matches.push(Number(pid));
  } catch {}
}
if (matches.length !== 1 || matches[0] <= 1) process.exit(3);
process.kill(matches[0], signal);
`;

const localReport = async row => JSON.parse(await docker("exec", row.entry.name, "node", "-e", controlReader,
  "/run/forwardx-agent/fxp-entry-group-v1-" + row.tunnelId + ".json.sock"));

const endpointFor = (report, node) => report.endpoints.find(exit => exit.address.startsWith(node.ip + ":"));

function signalExit(row, node, port, mode) {
  const path = "/run/forwardx-agent/fxp-exit-" + row.tunnelId + "-0-" + port + ".json";
  return docker("exec", node.name, "node", "-e", signalFixture, path, mode);
}

export async function confirmResilienceReady(entries) {
  await retry(async () => {
    for (const row of entries) {
      const report = await localReport(row);
      assert.equal(report.state, "live");
      assert.ok(report.endpoints.filter(exit => exit.state === "ready").length >= 2);
    }
  }, 40);
}

export async function verifyExitInterruption({ entries, primary, secondary, original, connect, send, evidence }) {
  const row = entries[0];
  const signal = mode => signalExit(row, primary, row.listenPort, mode);
  await signal("SIGSTOP");
  const injected = Date.now();
  let backup;
  try {
    const failed = await retry(async () => {
      const report = await localReport(row);
      assert.equal(endpointFor(report, primary)?.state, "quarantined");
      assert.equal(endpointFor(report, secondary)?.state, "ready");
      return report.faults.findLast(fault => fault.type === "exit-unreachable" && fault.address.startsWith(primary.ip + ":"));
    }, 20);
    assert.ok(failed);
    backup = await connect(row);
    await send(original[1]);
    evidence("phase05-runtime-fault", { ruleId: row.ruleId, entryId: row.entry.id, exitId: primary.id,
      detectedMs: failed.at - injected, recoveryMs: Date.now() - injected, healthyOriginalTCP: 1 });
  } finally {
    await signal("SIGCONT");
  }
  try {
    const recovered = await retry(async () => {
      const report = await localReport(row);
      assert.equal(endpointFor(report, primary)?.state, "ready");
      return report.faults.findLast(fault => fault.type === "exit-recovered" && fault.since);
    }, 30);
    assert.ok(recovered);
    await send(backup);
    evidence("phase05-runtime-recovered", { ruleId: row.ruleId, exitId: primary.id, at: recovered.at, since: recovered.since });
  } finally {
    backup?.destroy();
  }
}

export async function verifyCombinedExitFaults({ lab, entries, primary, secondary, original, connect, send, evidence }) {
  const row = entries[0];
  const secondaryPort = Number(endpointFor(await localReport(row), secondary)?.address.split(":")[1]);
  assert.ok(Number.isInteger(secondaryPort) && secondaryPort > 0);
  const primarySignal = mode => signalExit(row, primary, row.listenPort, mode);
  const secondarySignal = mode => signalExit(row, secondary, secondaryPort, mode);
  let backup;
  await primarySignal("SIGSTOP");
  try {
    await lab.reconnect(row.entry, async () => {
      const local = await retry(async () => {
        const report = await localReport(row);
        assert.equal(report.state, "autonomous");
        assert.equal(endpointFor(report, primary)?.state, "quarantined");
        assert.equal(endpointFor(report, primary)?.active, 1);
        return report;
      }, 45);
      // A stalled existing socket still owns the single autonomous shared slot.
      // Simulate only its client's disconnect before requesting a replacement.
      await assert.rejects(connect(row), "the still-accounted connection must prevent over-allocation");
      original[0].resetAndDestroy();
      await retry(async () => assert.equal(endpointFor(await localReport(row), primary)?.active, 0), 40);
      backup = await connect(row);
      await assert.rejects(connect(row));
      await send(original[1]);
      evidence("phase051-exit-and-control-outage", { entryId: row.entry.id, backupExitId: secondary.id,
        keptHealthyTCP: 1, autonomyAdmitted: 1, occupiedSlotRejected: true, overQuotaRejected: true,
        flappingObserved: local.faults.some(event => event.type === "exit-flapping") });
      assert.ok(local.faults.some(event => event.type === "exit-flapping"), "repeated failure must extend quarantine");
    });
    await retry(async () => assert.equal((await localReport(row)).state, "live"), 45);
    await send(backup);
  } finally {
    backup?.destroy();
    await primarySignal("SIGCONT");
  }
  await confirmResilienceReady(entries);

  await primarySignal("SIGSTOP");
  try {
    await secondarySignal("SIGSTOP");
    try {
      await retry(async () => {
        const report = await localReport(row);
        for (const exit of [primary, secondary]) assert.equal(endpointFor(report, exit)?.state, "quarantined");
      }, 25);
      await assert.rejects(connect(row), "a failed pair must reject a new connection");
      await send(original[1]);
      evidence("phase051-all-exits-unavailable", { entryId: row.entry.id, failedExitIds: [primary.id, secondary.id],
        healthyTCP: 1, newConnectionRejected: true });
    } finally { await secondarySignal("SIGCONT"); }
  } finally { await primarySignal("SIGCONT"); }
  await confirmResilienceReady(entries);
  original[0] = await connect(row);
  await send(original[1]);
}

export async function verifyLocalAutonomy({ lab, entries, rpc, connect, send, evidence }) {
  const row = entries[0];
  let existing;
  try {
    await lab.reconnect(row.entry, async () => {
      const local = await retry(async () => {
        const report = await localReport(row);
        assert.equal(report.state, "autonomous");
        return report;
      }, 45);
      existing = await connect(row);
      await assert.rejects(connect(row), "second new connection must exceed the autonomous slot");
      await send(existing);
      evidence("phase05-control-autonomy", { ruleId: row.ruleId, entryId: row.entry.id,
        leaseExpiredAt: local.since, cap: 1, admitted: 1 });
    });
    const reconnectedAt = Date.now();
    const restored = await retry(async () => {
      const report = await localReport(row);
      assert.equal(report.state, "live");
      return report;
    }, 45).catch(async error => {
      const [local, panel, hosts] = await Promise.allSettled([
        localReport(row), rpc("smartBalancing.exitExecution"), rpc("monitoring.snapshot", { view: "hosts" }),
      ]);
      evidence("phase05-control-recovery-failed", { entryId: row.entry.id, tunnelId: row.tunnelId,
        local: local.status === "fulfilled" ? local.value : null,
        panel: panel.status === "fulfilled" ? { phase: panel.value.phase, at: panel.value.sampledAt,
          granted: panel.value.entries.some(entry => entry.hostId === row.entry.id) } : null,
        online: hosts.status === "fulfilled" ? hosts.value.hosts.find(host => host.id === row.entry.id)?.online : null });
      throw error;
    });
    assert.ok(restored.faults.some(event => event.type === "control-lease-renewed"));
    await send(existing);
    evidence("phase05-control-resynchronized", { ruleId: row.ruleId, entryId: row.entry.id,
      resynchronizedMs: Date.now() - reconnectedAt, uninterruptedTCP: 1 });
  } finally {
    existing?.destroy();
  }
}
