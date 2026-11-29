import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { retry } from "./phase031-workload.mjs";
import { confirmResilienceReady, verifyCombinedExitFaults, verifyExitInterruption, verifyLocalAutonomy } from "./phase05-resilience-acceptance.mjs";

export async function exerciseExitExecution({ lab, exitDeviceGroupId, rpc, post, snapshot, readings, evidence }) {
  const [primary, secondary] = lab.exit;
  const resilience = process.env.FORWARDMAX_PHASE05_RESILIENCE === "1";
  const stability = process.env.FORWARDMAX_PHASE051_STABILITY === "1";
  const destination = resilience ? secondary : primary;
  const receiverIndex = 120;
  const entries = [];
  for (const node of lab.nodes) {
    const iface = await lab.iface(node.name, node.ip);
    await post("monitoring.capacity", { hostId: node.id, config: { ratedIn: 1000, ratedOut: 1000, interface: iface, roles: [node.role] } });
  }
  const setUpstreamCapacity = mbps => post("smartBalancing.save", { mode: "off", capacity: { upstreams: [
    { id: 1, name: "Fixture shared upstream", hosts: [primary.id, secondary.id], uploadMbps: mbps, downloadMbps: mbps },
  ] } });
  await setUpstreamCapacity(900);
  for (const [index, entry] of lab.entry.entries()) {
    const listenPort = 17920 + index;
    const tunnel = await post("tunnels.create", { name: "TCP execution fixture " + index, mode: "forwardx", forwardxVersion: "v1",
      entryHostId: entry.id, exitHostId: primary.id, networkType: "private", connectHost: primary.ip, listenPort,
      loadBalanceEnabled: true, loadBalanceStrategy: "fallback", loadBalanceExits: [{ hostId: secondary.id, connectHost: secondary.ip }] });
    const port = 20125 + index;
    const rule = await post("rules.create", { name: "TCP admission fixture " + index, hostId: entry.id, tunnelId: tunnel.id,
      forwardType: "gost", protocol: "tcp", sourcePort: port, targetIp: destination.ip, targetPort: 31000 + receiverIndex });
    entries.push({ entry, tunnelId: tunnel.id, ruleId: rule.id, port, listenPort });
  }
  const config = (drain = false) => ({ mode: "isolated", ...(resilience ? { resilience: { autonomySlots: 1,
    ...(stability ? { flapCount: 2, flapHoldSeconds: 12 } : {}) } } : {}), tunnels: entries.map(row => ({
    tunnelId: row.tunnelId, entryHostId: row.entry.id, deviceGroupId: exitDeviceGroupId, rules: [{ id: row.ruleId }],
    members: [{ hostId: primary.id, weight: 100, priority: 0, state: drain ? "drain" : "eligible" },
      { hostId: secondary.id, weight: 100, priority: 1, state: "eligible" }],
  })) });
  await post("smartBalancing.saveExitExecution", config());
  const grants = async (drain = false) => retry(async () => {
    const status = await rpc("smartBalancing.exitExecution");
    assert.equal(status.phase, "ready");
    assert.equal(status.entries.length, 2);
    for (const row of status.entries) {
      const limits = row.policies[0].policy.exits;
      assert.ok(limits[1].limit > 0, "backup needs real availability and a fresh Agent probe " + JSON.stringify(limits));
      assert.equal(limits[0].limit > 0, !drain);
    }
    return status.entries;
  }, 145, 1500);
  const sockets = new Set();
  const send = async socket => {
    const result = once(socket, "data", { signal: AbortSignal.timeout(5000) });
    socket.write("isolated TCP stream");
    const [reply] = await result;
    assert.equal(reply[0], receiverIndex);
  };
  const connect = async row => {
    const socket = net.connect({ host: row.entry.ip, port: row.port, localAddress: lab.clientAddress, family: 4 });
    socket.on("error", () => {});
    sockets.add(socket);
    await once(socket, "connect", { signal: AbortSignal.timeout(5000) });
    await send(socket);
    return socket;
  };
  const observe = (row, want) => retry(async () => {
    const result = (await snapshot(row.ruleId)).rules[0];
    assert.deepEqual(result.observedExitIds.sort(), [...want].sort());
    return result.observedTCPPeers;
  }, 18, 1000);
  let verified = false;
  try {
    const baseline = await grants();
    if (resilience) await confirmResilienceReady(entries);
    // The next encrypted Agent presence applies the lease on each entry socket.
    const original = await Promise.all(entries.map(connect));
    const firstPeers = await Promise.all(entries.map(row => observe(row, [primary.id])));
    if (resilience) await verifyExitInterruption({ entries, primary, secondary, original, connect, send, evidence });
    if (stability) {
      await verifyCombinedExitFaults({ lab, entries, primary, secondary, original, connect, send, evidence });
      const { hosts } = await rpc("monitoring.snapshot", { view: "hosts" });
      const offered = hosts.filter(host => [primary.id, secondary.id].includes(host.id)).reduce((sum, host) => sum + (host.rx ?? 0), 0);
      assert.ok(offered > 1, "shared capacity exercise requires actual offered traffic");
      await setUpstreamCapacity(1);
      try {
        await retry(async () => {
          const status = await rpc("smartBalancing.exitExecution");
          assert.equal(status.entries.length, 2);
          assert.ok(status.entries.every(entry => entry.policies[0].policy.upstreams["upstream:1"] === 0));
        }, 25);
        await new Promise(resolve => setTimeout(resolve, 6000));
        for (const row of entries) await assert.rejects(connect(row));
        await send(original[1]);
        evidence("phase051-shared-capacity", { offeredMbps: offered, ceilingMbps: 1, partitionSlots: [0, 0], healthyTCP: 1 });
      } finally { await setUpstreamCapacity(900); }
      await grants();
    }
    await post("smartBalancing.saveExitExecution", config(true));
    const drained = await grants(true);
    await new Promise(resolve => setTimeout(resolve, 6000));
    await Promise.all(entries.map(connect));
    const drainingPeers = await Promise.all(entries.map(row => observe(row, [primary.id, secondary.id])));
    await Promise.all(original.map(send));
    evidence("exit-execution-live", { entries: entries.map(({ tunnelId, ruleId }) => ({ tunnelId, ruleId })),
      baseline, drained, firstPeers, drainingPeers, uninterruptedOriginal: original.length });
    verified = true;
  } finally {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (!verified) await post("smartBalancing.saveExitExecution", { mode: "off" });
  }
  if (resilience) {
    try { await verifyLocalAutonomy({ lab, entries, rpc, connect, send, evidence }); }
    finally { for (const socket of sockets) socket.destroy(); sockets.clear(); }
  }
  const rules = entries.map(({ entry, ruleId, port }) => ({ entry, id: ruleId, sourcePort: port }));
  return { rules, async verifyNewConnections() {
    // The original selector prefers the primary. A draining primary plus a
    // new successful socket at the backup detects a cleared or expired lease.
    const destinationIndex = resilience ? 1 : 0;
    const before = (await readings())[destinationIndex][receiverIndex];
    try {
      for (const entry of entries) {
        try {
          await connect(entry);
        } catch (error) {
          throw new Error(`new exit connection failed for entry ${entry.entry.id} rule ${entry.ruleId}: ${error.message}`, { cause: error });
        }
      }
      // Both routes dial the same configured target. Its accepted peer address
      // identifies the FXP exit that actually connected to it.
      const after = (await readings())[destinationIndex][receiverIndex];
      const admitted = ip => (after.tcpAcceptedByPeer[ip] ?? 0) - (before.tcpAcceptedByPeer[ip] ?? 0);
      const admittedOnPrimary = admitted(primary.ip);
      const admittedOnBackup = admitted(secondary.ip);
      assert.equal(after.tcpAccepted - before.tcpAccepted, entries.length, "all probes must reach the configured target");
      assert.equal(admittedOnPrimary, 0, "drained primary must receive no new connections");
      assert.equal(admittedOnBackup, entries.length, "both new streams must reach the target through the backup");
      return { rules: rules.map(row => row.id), primaryId: primary.id, backupId: secondary.id,
        admittedOnPrimary, admittedOnBackup };
    } finally {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    }
  }, async disable() {
    await post("smartBalancing.saveExitExecution", { mode: "off" });
  } };
}
