import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { docker, startLab } from "./phase031-lab.mjs";
import { createWorkload, retry } from "./phase031-workload.mjs";

const [image, revision, artifact] = process.argv.slice(2);
assert.ok(image && /^[a-f0-9]{40}$/.test(revision) && artifact);
const run = promisify(execFile);
const tc = (...args) => run("sudo", ["-n", "tc", ...args], { timeout: 10_000 });
const evidence = (stage, data) => {
  appendFileSync(artifact, JSON.stringify({ stage, ...data }) + "\n");
  console.log(stage);
};

let lab, workload, device;
let qdiscInstalled = false;
const listeners = [];

async function receiver(port, peers) {
  const server = net.createServer(socket => {
    peers.add(socket.remoteAddress);
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  listeners.push(server);
  server.listen(port, lab.clientAddress);
  await once(server, "listening");
}

async function startFXP(node, spec) {
  const path = "/tmp/shared-bottleneck-" + spec.role + "-" + spec.tunnelId + ".json";
  await docker("exec", node.name, "sh", "-c", 'umask 077; printf "%s" "$2" >"$1"',
    "fxp-fixture", path, JSON.stringify(spec));
  await docker("exec", "-d", node.name, "sh", "-c",
    'exec /app/dist/agent/forwardx-fxp-linux-amd64 -config "$1" >"$1.log" 2>&1', "fxp-fixture", path);
}

async function lane(index, targetPort) {
  const entry = lab.entry[index % 2];
  const exit = lab.exit[index % 2];
  const shared = { tunnelId: 900 + index, protocol: "tcp", key: randomBytes(24).toString("hex") };
  const exitPort = 17940 + index;
  const sourcePort = 20240 + index;
  await startFXP(exit, { ...shared, role: "exit", ruleId: 0, listenPort: exitPort });
  await startFXP(entry, { ...shared, role: "entry", ruleId: index + 1, listenPort: sourcePort,
    exitHost: exit.ip, exitPort, targetIp: lab.clientAddress, targetPort });
  return { id: index + 1, entry, sourcePort };
}

async function ready(row) {
  const socket = net.connect({ host: row.entry.ip, port: row.sourcePort, localAddress: lab.clientAddress, family: 4 });
  socket.on("error", () => {});
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(2000) });
    const reply = once(socket, "data", { signal: AbortSignal.timeout(2000) });
    socket.write("echo");
    assert.equal((await reply)[0].toString(), "echo");
  } finally {
    socket.destroy();
  }
}

async function rates(seconds) {
  const initial = workload.snapshot();
  const at = performance.now();
  await wait(seconds * 1000);
  const elapsed = (performance.now() - at) / 1000;
  return workload.snapshot().map((row, index) => {
    assert.ok(row.alive && row.interrupted === 0 && row.received > initial[index].received,
      "same FXP client connection must continue transferring payload");
    return 8 * (row.received - initial[index].received) / elapsed / 1_000_000;
  });
}

try {
  lab = await startLab({ image, revision, evidence });
  workload = createWorkload(lab.clientAddress);
  const port = 31250;
  const peers = new Set();
  await receiver(port, peers);
  await receiver(port + 1, new Set());
  const lanes = await Promise.all([lane(0, port), lane(1, port), lane(2, port + 1)]);
  await Promise.all(lanes.map(row => retry(() => ready(row), 20)));
  for (const row of lanes) await retry(() => workload.open(row, row.id === 3 ? 1 : 7), 15);
  const before = await rates(5);
  assert.ok(before[0] >= 6.3 && before[1] >= 6.3 && before[2] >= 0.8);
  assert.deepEqual([...peers].sort(), lab.exit.map(row => row.ip).sort());

  const addresses = JSON.parse((await run("ip", ["-4", "-j", "addr", "show", "type", "bridge"])).stdout);
  device = addresses.find(row => row.addr_info?.some(address => address.local === lab.clientAddress))?.ifname;
  assert.match(device, /^br-[a-f0-9]{12}$/);
  await tc("qdisc", "add", "dev", device, "root", "handle", "10:", "prio", "bands", "3",
    "priomap", ...Array(16).fill("0"));
  qdiscInstalled = true;
  await tc("filter", "add", "dev", device, "protocol", "ip", "parent", "10:", "pref", "1", "u32",
    "match", "ip", "src", lab.clientAddress + "/32", "match", "ip", "sport", String(port), "0xffff", "flowid", "10:3");
  await tc("qdisc", "add", "dev", device, "parent", "10:3", "handle", "30:", "netem",
    "rate", "8mbit", "delay", "20ms", "3ms", "loss", "1%", "limit", "300");
  await wait(3000);
  const constrained = await rates(12);
  const queue = JSON.parse((await tc("-s", "-j", "qdisc", "show", "dev", device)).stdout)
    .find(row => row.handle === "30:" && row.kind === "netem");
  assert.ok(queue?.packets > 0 && queue.drops > 0, "shared netem queue must process and drop actual packets");
  assert.ok(constrained[0] + constrained[1] < 9.1 && constrained[0] + constrained[1] > 3, "expected one aggregate limit");
  assert.ok(constrained[2] >= 0.8, "unrelated TCP path must keep advancing");

  await tc("qdisc", "del", "dev", device, "root");
  qdiscInstalled = false;
  await retry(async () => {
    const recovered = await rates(5);
    assert.ok(recovered[0] >= 6.3 && recovered[1] >= 6.3 && recovered[2] >= 0.8);
    evidence("shared-physical-bottleneck", { source: revision, exitPeers: [...peers].sort(), limitMbps: 8,
      beforeMbps: before, restrictedMbps: constrained, recoveredMbps: recovered, packets: queue.packets,
      drops: queue.drops, uninterruptedTCP: 3 });
  }, 22);
} catch (error) {
  evidence("shared-bottleneck-error", { error: error.message });
  console.log("::error title=Phase 05.1 shared bottleneck::" + error.message.slice(0, 700).replaceAll("%", "%25").replaceAll("\n", "%0A"));
  for (const node of lab?.nodes ?? []) {
    const logs = await docker("exec", node.name, "sh", "-c", "tail -n 8 /tmp/shared-bottleneck-*.log").catch(() => "");
    evidence("shared-bottleneck-runtime", { node: node.label, logs });
  }
  throw error;
} finally {
  if (qdiscInstalled) await tc("qdisc", "del", "dev", device, "root").catch(() => {});
  workload?.stop();
  await lab?.cleanup();
  for (const server of listeners) server.close();
}
