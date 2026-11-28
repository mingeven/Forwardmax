import assert from "node:assert/strict";
import dgram from "node:dgram";
import net from "node:net";
import { setTimeout as wait } from "node:timers/promises";

export async function retry(check, seconds, pauseMs = 500) {
  const until = performance.now() + seconds * 1000;
  let lastError;
  do {
    try { return await check(); } catch (error) { lastError = error; }
    await wait(pauseMs);
  } while (performance.now() < until);
  throw lastError;
}

export function createWorkload(sourceIPv4) {
  assert.ok(net.isIPv4(sourceIPv4), "fixture client uses its isolated bridge address");
  const payload = Buffer.alloc(8192, 0x2e);
  const clients = new Map();
  let last = performance.now();
  const sender = setInterval(() => {
    const now = performance.now();
    for (const row of clients.values()) {
      if (row.expectedClose || row.socket.destroyed) continue;
      row.budget = Math.min(row.budget + (now - last) * row.mbps * 125, payload.byteLength * 12);
      while (row.budget >= payload.byteLength && !row.socket.writableNeedDrain) {
        row.budget -= payload.byteLength;
        row.sent += payload.byteLength;
        row.socket.write(payload);
      }
    }
    last = now;
  }, 20);

  return {
    async open(rule, mbps) {
      assert.ok(net.isIPv4(rule.entry.ip));
      assert.ok(!clients.has(rule.id), "duplicate client for rule " + rule.id);
      const socket = await new Promise((resolve, reject) => {
        const dial = net.connect({ host: rule.entry.ip, port: rule.sourcePort, localAddress: sourceIPv4, family: 4 });
        dial.setTimeout(3000, () => dial.destroy(new Error("fixture TCP connect timeout")));
        dial.once("error", reject).once("connect", () => {
          dial.setTimeout(0);
          resolve(dial);
        });
      });
      const row = { socket, mbps, sent: 0, received: 0, budget: 0, expectedClose: false, interrupted: 0 };
      socket.on("data", chunk => { row.received += chunk.length; });
      socket.on("error", () => {});
      socket.on("close", () => { if (!row.expectedClose) row.interrupted++; });
      clients.set(rule.id, row);
      return row;
    },
    close(id) {
      const row = clients.get(id);
      if (!row) return;
      row.expectedClose = true;
      row.socket.destroy();
      clients.delete(id);
      return row;
    },
    setRate(id, mbps) {
      const row = clients.get(id);
      assert.ok(row && !row.socket.destroyed);
      row.mbps = mbps;
      row.budget = 0;
    },
    snapshot() {
      return Array.from(clients, ([ruleId, row]) => ({
        ruleId, sent: row.sent, received: row.received, interrupted: row.interrupted,
        alive: !row.socket.destroyed, targetMbps: row.mbps,
      }));
    },
    stop() {
      clearInterval(sender);
      for (const id of clients.keys()) this.close(id);
    },
  };
}

export async function roundTripUDP(rule, sourceIPv4) {
  const probe = Buffer.from("fwx-monitoring-tcp-udp-" + rule.id);
  const socket = dgram.createSocket("udp4");
  try {
    await new Promise((resolve, reject) => socket.once("error", reject).bind({ address: sourceIPv4, port: 0 }, resolve));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("UDP echo timeout on rule " + rule.id)), 3000);
      socket.once("message", (reply, peer) => {
        clearTimeout(timer);
        try {
          assert.deepEqual(reply, probe);
          assert.equal(peer.address, rule.entry.ip);
          assert.equal(peer.port, rule.sourcePort);
          resolve();
        } catch (error) { reject(error); }
      });
      socket.send(probe, rule.sourcePort, rule.entry.ip, error => {
        if (error) { clearTimeout(timer); reject(error); }
      });
    });
  } finally {
    socket.close();
  }
  return probe.byteLength;
}
