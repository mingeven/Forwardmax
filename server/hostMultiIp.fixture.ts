import assert from "node:assert/strict";
import * as runtime from "./dbRuntime";
import * as db from "./db";
import { ensureDatabaseSchema } from "./dbSchema";
import { hostsRouter } from "./routers/hosts";
import { mergeAgentReportedAddress } from "./agentAddressState";
import { scheduleHostDdnsUpdate } from "./hostDdns";

await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB! } });
const originalFetch = globalThis.fetch;
const requests: Array<{ recordType: string; values: string[]; action: string }> = [];
let rejectA = false;
globalThis.fetch = async (input, init) => {
  assert.equal(String(input), "https://ddns.invalid/replace", "no real provider calls are allowed");
  const body = JSON.parse(String(init?.body)); requests.push(body);
  return new Response(rejectA ? "simulated DNS failure" : "ok", { status: rejectA ? 503 : 200 });
};
async function settled(predicate: (host: any) => boolean) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const host = await db.getHostById(1);
    if (predicate(host)) return host!;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("DDNS update did not converge");
}
async function synchronize(force = false) {
  await db.updateHost(1, { lastDdnsError: "pending test synchronization" });
  scheduleHostDdnsUpdate(await db.getHostById(1), "multi-ip-test", { force });
  return settled(host => host.lastDdnsError === null);
}
try {
  // A pre-feature table must acquire the new nullable inventory/preferences and
  // default primary-only mode through the regular cross-database schema path.
  await runtime.executeRaw('CREATE TABLE hosts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, ip TEXT NOT NULL, agentToken TEXT, userId INTEGER NOT NULL)');
  await ensureDatabaseSchema();
  for (const id of [1, 2, 3]) await runtime.insertAndGetId("users", { id, username: `user-${id}`, password: "test", name: `User ${id}`, role: id === 1 ? "admin" : "user" });
  await runtime.insertAndGetId("hosts", { id: 1, name: "Multi IP", ip: "1.1.1.1", ipv4: "1.1.1.1", ipv6: "2606:4700:4700::1111", ipv4Addresses: '["1.1.1.1","8.8.8.8"]', ipv6Addresses: '["2606:4700:4700::1001","2606:4700:4700::1111"]', agentToken: "test-token", userId: 2 });
  assert.equal((await db.getHostById(1))!.ddnsAddressMode, "primary");
  const caller = (id: number, role: string) => hostsRouter.createCaller({ user: { id, role }, req: { headers: {}, socket: {} }, res: {}, authSession: null, authFailureReason: null } as any);
  const admin = caller(1, "admin"), owner = caller(2, "user"), stranger = caller(3, "user");
  await assert.rejects(stranger.update({ id: 1, preferredIpv4: "8.8.8.8" }), (error: any) => error.code === "FORBIDDEN");
  await assert.rejects(owner.update({ id: 1, preferredIpv4: "8.8.8.8" }), (error: any) => error.code === "FORBIDDEN");
  await assert.rejects(admin.update({ id: 1, preferredIpv4: "9.9.9.9" }), /主 IP/);
  await assert.rejects(admin.update({ id: 1, preferredIpv4: "2606:4700:4700::1111" }), /主 IP/);
  await admin.update({ id: 1, preferredIpv4: "8.8.8.8", preferredIpv6: "2606:4700:4700::1001" });
  let host = (await db.getHostById(1))!;
  assert.equal(host.ipv4, "8.8.8.8"); assert.equal(host.ip, "8.8.8.8"); assert.equal(host.ipv6, "2606:4700:4700::1001");
  assert.equal(host.ddnsEnabled, false); assert.equal(host.ddnsAddressMode, "primary", "primary selection alone preserves DDNS settings");
  // Authoritative Agent inventory changes preserve valid selected primaries.
  await db.updateHost(1, mergeAgentReportedAddress({ ipv4: "1.1.1.1", ipv4Addresses: ["8.8.8.8", "1.1.1.1"], ipv6Addresses: ["2606:4700:4700::1001", "2606:4700:4700::1111"] }, host));
  assert.equal((await db.getHostById(1))!.ipv4, "8.8.8.8");
  await db.setSettings({ ddnsEnabled: "true", ddnsProvider: "webhook", ddnsWebhookUrl: "https://ddns.invalid/replace", ddnsWebhookMethod: "POST" });
  await assert.rejects(admin.update({ id: 1, ddnsEnabled: true, ddnsDomain: "dual.example.com", ddnsIpVersion: "both", ddnsAddressMode: "all" }), /IPv4 A/);
  assert.equal(requests.length, 0);
  await admin.update({ id: 1, ddnsEnabled: true, ddnsDomain: "dual.example.com", ddnsIpVersion: "ipv4", ddnsAddressMode: "all" });
  host = await settled(item => !!item.lastDdnsAt && !item.lastDdnsError);
  assert.equal(host.ddnsRecordType, "A");
  assert.deepEqual(requests.map(item => [item.recordType, item.values]), [["A", ["1.1.1.1", "8.8.8.8"]]]);
  requests.length = 0;
  // Shrinking the inventory replaces the complete set, not just one record.
  await db.updateHost(1, mergeAgentReportedAddress({ ipv4: "1.1.1.1", ipv4Addresses: ["1.1.1.1"], ipv6: "2606:4700:4700::1111", ipv6Addresses: ["2606:4700:4700::1111"] }, host));
  await synchronize();
  assert.deepEqual(requests.map(item => item.values), [["1.1.1.1"]]);
  // Restore aliases, then change to primary-only: stale alias records go away.
  host = (await db.getHostById(1))!;
  await db.updateHost(1, mergeAgentReportedAddress({ ipv4: "1.1.1.1", ipv4Addresses: ["1.1.1.1", "8.8.8.8"], ipv6Addresses: ["2606:4700:4700::1001", "2606:4700:4700::1111"] }, host));
  await synchronize(); requests.length = 0;
  await admin.update({ id: 1, ddnsAddressMode: "primary" });
  host = await settled(item => !!item.lastDdnsAt && !item.lastDdnsError);
  assert.deepEqual(requests.map(item => item.values), [["8.8.8.8"]]);
  // A failed IPv4 write retries until successful, without issuing AAAA.
  requests.length = 0; rejectA = true;
  await db.updateHost(1, { lastDdnsValue: null, lastDdnsError: "pending" });
  scheduleHostDdnsUpdate(await db.getHostById(1), "retry-test");
  await settled(item => String(item.lastDdnsError).includes("simulated DNS failure"));
  assert.deepEqual(requests.map(item => item.recordType), ["A"]);
  requests.length = 0; rejectA = false;
  await synchronize();
  assert.deepEqual(requests.map(item => item.recordType), ["A"]);
  // Old BOTH settings are retained and no AAAA mutation is sent, even with
  // live IPv6 inventory changes, IPv4 missing or the feature disabled.
  requests.length = 0;
  await db.updateHost(1, { ddnsRecordType: "BOTH", ddnsIpVersion: "both", ipv6: null, ipv6Addresses: "[]" });
  await synchronize(true);
  assert.equal((await db.getHostById(1))!.ddnsRecordType,"BOTH");
  assert.deepEqual(requests.map(item => item.recordType), ["A"]);
  requests.length = 0;
  await admin.update({ id: 1, ddnsEnabled:false, entryIp:"display.example.net" });
  scheduleHostDdnsUpdate(await db.getHostById(1), "disabled-test", {force:true});
  await new Promise(resolve => setTimeout(resolve,80));
  assert.equal(requests.length,0);
  // Changing record type alone is supported by the API too.
  await admin.update({ id: 1, ddnsRecordType: "A", ddnsEnabled:true });
  host = await settled(item => !!item.lastDdnsAt && !item.lastDdnsError);
  assert.equal(host.ddnsIpVersion, "ipv4");
  assert.equal((await db.getHostOptions()).find((item: any) => item.id === 1)!.ddnsIpVersion, "ipv4");
  await admin.update({ id: 1, preferredIpv4: null, preferredIpv6: null });
  await settled(item => !item.lastDdnsError);
  assert.equal((await db.getHostById(1))!.preferredIpv4, null);
} finally {
  globalThis.fetch = originalFetch;
  await runtime.closeDatabase();
}
