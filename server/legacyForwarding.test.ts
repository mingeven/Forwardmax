import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("legacy retirement reserves ports until the correct Agent reports the delete revision", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmx-retirement-"));
  const file = path.join(dir, "panel.db");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.DATABASE_CONFIG_PATH = path.join(dir, "database.json");
  process.env.SQLITE_PATH = file;
  const runtime = await import("./dbRuntime");
  const schema = await import("./dbSchema");
  const legacy = await import("./legacyForwarding");
  const ports = await import("./repositories/tunnelRepository");
  const { legacyForwardingRouter } = await import("./routers/legacyForwarding");
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: file } });
  const context = (role: string, secure: boolean) => ({ user: { role, id: 1 }, req: { secure, headers: {} }, res: {} }) as any;
  try {
    await schema.ensureDatabaseSchema();
    await runtime.insertAndGetId("users", { id: 1, username: "fixture", password: "existing-hash", role: "admin" });
    const aliases = JSON.stringify({ enabled: true, defaultIndex: 0, entries: [{ label: "专线", address: "192.0.2.1", enabled: true }] });
    await runtime.insertAndGetId("hosts", { id: 1, userId: 1, name: "入口", ip: "11.77.31.21", clientEntryAddresses: aliases });
    const base = { userId: 1, hostId: 1, name: "旧规则", publicIp: "11.77.31.21" };
    const tcpResource = await runtime.insertAndGetId("reality_resources", { userId: 1, hostId: 1, name: base.name,
      coverIP: "11.77.31.23", serverName: "fixture.example" });
    const udpResource = await runtime.insertAndGetId("hysteria_resources", { ...base, resourceKey: "3".repeat(32), serverName: "quic.fixture.example" });
    const id = "1".repeat(32);
    const udpId = "2".repeat(32);
    const old = { ...base, revision: 1, port: 31001, targetIP: "11.77.31.22", targetPort: 8080,
      credential: "archived-credential", state: "enabled", usage: "{\"in\":420}" };
    await runtime.insertAndGetId("reality_rules", { ...old, ruleKey: id, resourceId: tcpResource });
    await runtime.insertAndGetId("hysteria_rules", { ...old, ruleKey: udpId, resourceId: udpResource, hopPorts: 4, reservedPort: 31001 });
    await runtime.insertAndGetId("https_proxies", { ...base, resourceKey: "4".repeat(32), domain: "https.fixture.example", environment: "custom", port: 31443, credential: "https-credential" });
    for (const table of ["reality_resources", "reality_rules", "hysteria_resources", "hysteria_rules"]) {
      await runtime.executeRaw(`ALTER TABLE ${table} DROP COLUMN "retiredAt"`);
    }
    await schema.ensureDatabaseSchema();

    const admin = legacyForwardingRouter.createCaller(context("admin", true));
    const request = { id, protocol: "reality" as const };
    await assert.rejects(legacyForwardingRouter.createCaller(context("user", true)).status(), /permission|权限|admin|FORBIDDEN/i);
    await assert.rejects(legacyForwardingRouter.createCaller(context("admin", false)).retireRule(request), /HTTPS/);
    assert.ok(!JSON.stringify(await admin.status()).includes(old.credential));
    assert.ok(await legacy.hasLegacyForwardingHost(1));
    const presence = { realityVersion: 1, hysteriaVersion: 1 };
    assert.equal(await legacy.legacyRetirementPresence(1, presence), undefined);
    assert.equal(await ports.isPortUsedOnHost(1, old.port, undefined, "tcp"), true);
    assert.equal(await ports.isPortUsedOnHost(1, old.port + 3, undefined, "udp"), true);
    assert.equal(await ports.isPortUsedOnHost(1, old.port + 4, undefined, "udp"), false);
    await Promise.all([admin.retireRule(request), admin.retireRule(request)]);
    assert.deepEqual(await legacy.legacyRetirementPresence(1, presence), { rules: [{ id, revision: 2, state: "delete" }], forget: [] });
    const deleted = { id, revision: 2, phase: "deleted", ignored: "ignored" };
    await legacy.legacyRetirementPresence(2, { ...presence, realityReports: [deleted] });
    await legacy.legacyRetirementPresence(1, { ...presence, realityReports: [{ ...deleted, revision: 1 }] });
    await assert.rejects(admin.archiveResource({ protocol: "reality", id: Number(tcpResource) }), /撤销回执/);
    assert.equal(await ports.isPortUsedOnHost(1, old.port, undefined, "tcp"), true);
    assert.deepEqual(await legacy.legacyRetirementPresence(1, { ...presence, realityReports: [deleted] }), { rules: [], forget: [id] });
    await admin.archiveResource({ protocol: "reality", id: Number(tcpResource) });
    assert.equal(await ports.isPortUsedOnHost(1, old.port, undefined, "tcp"), false);
    assert.equal(await ports.isPortUsedOnHost(1, 31443, undefined, "tcp"), true);
    assert.equal(await ports.isPortUsedOnHost(1, old.port + 3, undefined, "udp"), true);
    const [archive] = await runtime.queryRaw<any>("SELECT * FROM reality_rules");
    assert.equal(archive.usage, old.usage);
    assert.equal(archive.credential, old.credential);
    assert.ok(archive.retiredAt);
    assert.equal((await runtime.queryRaw<any>('SELECT "clientEntryAddresses" FROM hosts'))[0].clientEntryAddresses, aliases);
    await admin.retireRule({ id: udpId, protocol: "hysteria" });
    assert.equal(await legacy.legacyRetirementPresence(1, { realityVersion: 1 }), undefined);
    await legacy.legacyRetirementPresence(1, { ...presence, realityReports: [{ ...deleted, id: udpId }] });
    await admin.archiveResource({ protocol: "hysteria", id: Number(udpResource) });
    assert.equal(await ports.isPortUsedOnHost(1, old.port + 3, undefined, "udp"), false);
    assert.equal(await legacy.hasLegacyForwardingHost(1), false);
  } finally {
    await runtime.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
