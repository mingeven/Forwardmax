import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("REALITY isolates owners, encrypted instructions, traffic and port reservations", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-reality-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = path.join(dir, "panel.db");
  process.env.DATABASE_CONFIG_PATH = path.join(dir, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(dir, "logs");
  const db = await import("./dbRuntime");
  await db.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
  try {
    await (await import("./dbSchema")).ensureDatabaseSchema();
    for (const [id, role] of [[1, "admin"], [2, "admin"], [3, "user"]] as const) {
      await db.insertAndGetId("users", { id, username: `user${id}`, password: "unused", role });
    }
    const service = await import("./realityService");
    const ruleKey = "1".repeat(32);
    const credential = service.createRealityCredential(ruleKey);
    const decrypted = service.realityCredential({ ruleKey, credential });
    assert.ok(!credential.includes(decrypted.uuid));
    assert.throws(() => service.realityCredential({ ruleKey: "2".repeat(32), credential }), { code: "PRECONDITION_FAILED" });
    const resourceId = await db.insertAndGetId("reality_resources", {
      userId: 1, hostId: 11, name: "测试资源", coverIP: "11.77.55.82", serverName: "cover.fixture.example", rateMbps: 7,
    });
    await db.insertAndGetId("reality_rules", {
      ruleKey, userId: 1, hostId: 11, resourceId, name: "中文规则", publicIp: "11.77.55.80", port: 21443,
      targetIP: "11.77.55.81", targetPort: 8081, credential, state: "enabled",
    });

    const desired = await service.realityPresence(11, { realityVersion: 1 });
    assert.equal(desired?.rules.length, 1);
    assert.equal(desired?.rules[0] && "privateKey" in desired.rules[0] && desired.rules[0].privateKey, decrypted.privateKey);
    assert.equal(await service.realityPresence(22, { realityVersion: 1 }), undefined);
    assert.equal(await service.realityPresence(11, {}), undefined);

    const { realityRouter } = await import("./routers/reality");
    const caller = (id: number, role: "admin" | "user", secure = true, impersonation = false) =>
      realityRouter.createCaller({ user: { id, role }, req: { secure, headers: {} }, res: {}, impersonation } as any);
    const root = caller(1, "admin");
    const other = caller(2, "admin");
    const user = caller(3, "user");
    assert.equal((await root.listRules())[0].phase, "queued");
    assert.equal((await root.listRules())[0].rx, null);
    assert.equal((await other.listRules()).length, 0);
    await assert.rejects(user.connection({ id: ruleKey }), { code: "NOT_FOUND" });
    await assert.rejects(other.connection({ id: ruleKey }), { code: "NOT_FOUND" });
    await assert.rejects(caller(1, "admin", false).connection({ id: ruleKey }), { code: "FORBIDDEN" });
    await assert.rejects(caller(1, "admin", true, true).connection({ id: ruleKey }), { code: "FORBIDDEN" });
    await assert.rejects(user.createRule({ resourceId: Number(resourceId), name: "not allowed", port: 80,
      targetIP: "11.77.55.81", targetPort: 443 }), { code: "FORBIDDEN" });

    const now = Date.now();
    const day = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
    const report = { id: ruleKey, revision: 1, phase: "running", usage: { epoch: 1, at: now,
      day, month: day.slice(0, 7), in: 1234, out: 4321, today: 5555, thisMonth: 5555, peak: 8, rx: 7, tx: 8, connections: 1 } };
    await service.realityPresence(22, { realityVersion: 1, realityReports: [report] });
    assert.equal((await root.listRules())[0].rx, null);
    await service.realityPresence(11, { realityVersion: 1, realityReports: [report] });
    const publicView = (await root.listRules())[0];
    assert.equal(publicView.rx, 7);
    assert.equal(publicView.today, 5555);
    assert.equal(JSON.stringify(publicView).includes(decrypted.uuid), false);
    const link = new URL((await root.connection({ id: ruleKey })).url);
    assert.equal(link.username, decrypted.uuid);
    assert.equal(link.searchParams.get("pbk"), decrypted.publicKey);
    assert.equal(link.searchParams.get("type"), "tcp");
    assert.equal(decodeURIComponent(link.hash.slice(1)), "中文规则");
    const ports = await import("./repositories/tunnelRepository");
    assert.equal(await ports.isPortUsedOnHost(11, 21443, undefined, "tcp"), true);
    assert.equal(await ports.isPortUsedOnHost(11, 21443, undefined, "udp"), false);
    assert.equal((await ports.getUsedPortsOnHost(11, undefined, "tcp")).has(21443), true);

    await root.changeRule({ id: ruleKey, action: "stop" });
    const stop = await service.realityPresence(11, { realityVersion: 1, realityReports: [report] });
    assert.deepEqual(stop?.rules, [{ id: ruleKey, revision: 2, state: "stopped" }]);
    assert.equal((await root.listRules())[0].rx, null);
    assert.equal((await root.listRules())[0].today, 5555);
    await root.changeRule({ id: ruleKey, action: "delete" });
    assert.equal((await root.listRules()).length, 1);
    assert.equal((await service.realityPresence(22, { realityVersion: 1, realityReports: [{ id: ruleKey, revision: 3, phase: "deleted" }] }))?.rules.length, 0);
    assert.equal((await root.listRules()).length, 1);
    assert.deepEqual((await service.realityPresence(11, { realityVersion: 1, realityReports: [{ id: ruleKey, revision: 3, phase: "deleted" }] }))?.forget, [ruleKey]);
    assert.equal((await root.listRules()).length, 0);
    assert.equal(await ports.isPortUsedOnHost(11, 21443, undefined, "tcp"), false);
  } finally {
    await db.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
