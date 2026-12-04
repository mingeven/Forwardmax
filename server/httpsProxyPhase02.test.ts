import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Phase 02 database, public-domain roles, traffic and persistent mail reservations", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-phase02-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = path.join(dir, "panel.db");
  process.env.DATABASE_CONFIG_PATH = path.join(dir, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(dir, "logs");
  const runtime = await import("./dbRuntime");
  const connect = () => runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH! } });
  await connect();
  try {
    await (await import("./dbSchema")).ensureDatabaseSchema();
    for (const [id, role] of [[1, "admin"], [2, "admin"], [3, "user"]] as const) {
      await runtime.insertAndGetId("users", { id, username: `user${id}`, password: "unused", role });
    }
    const { proxyVerificationCurrent, proxyVerificationDue, scheduleProxyDns } = await import("./httpsProxyService");
    const observation = Date.now();
    const running = { environment: "production", localPhase: "listening", lastCheckedAt: observation - 59 * 60_000,
      certificateExpiry: Math.floor(observation / 1000) + 86_400, checkRevision: 1, revision: 1,
      egressIp: "11.77.31.21", checkError: null, tcpAt: null, tcpStatus: null, tlsAt: null, tlsStatus: null } as const;
    assert.equal(proxyVerificationDue(running, observation), false);
    assert.equal(proxyVerificationDue(running, observation + 60_000), true);
    assert.equal(proxyVerificationCurrent(running, observation), true);
    assert.equal(proxyVerificationCurrent(running, observation + 62 * 60_000), false);
    assert.equal(proxyVerificationCurrent({ ...running, tcpStatus: "refused", tcpAt: Math.floor(observation / 1000) }, observation), false);
    assert.equal(proxyVerificationCurrent({ ...running, tlsStatus: "invalid", tlsAt: Math.floor(observation / 1000) }, observation), false);
    assert.equal(proxyVerificationCurrent({ ...running, revision: 2 }, observation), false);
    const retryId = "9".repeat(32);
    await runtime.insertAndGetId("https_proxies", { resourceKey: retryId, userId: 1, hostId: 999, name: "retry fixture",
      domain: "pending.fixture.example", port: 18443, publicIp: "11.77.31.21", credential: "fixture", environment: "production",
      platformDomainId: 1, dnsState: "pending", dnsRetryCount: 7, dnsRetryAt: 0 });
    await scheduleProxyDns(retryId);
    const readRetry = async () => (await runtime.queryRaw<{ dnsRetryAt: unknown; dnsRetryCount: number }>(
      'SELECT * FROM https_proxies WHERE "resourceKey"=?', [retryId]))[0];
    assert.equal((await readRetry()).dnsRetryAt, null);
    await scheduleProxyDns(retryId, true);
    assert.equal((await readRetry()).dnsRetryCount, 1);
    assert.ok(Number((await readRetry()).dnsRetryAt) > observation / 1000);

    const { httpsProxyRouter } = await import("./routers/httpsProxy");
    const caller = (id: number, role: "admin" | "user") => httpsProxyRouter.createCaller({
      user: { id, role }, req: { secure: true, headers: {} }, res: {},
    } as any);
    const root = caller(1, "admin");
    const admin = caller(2, "admin");
    const user = caller(3, "user");
    assert.equal((await root.publicDomains()).canManage, true);
    assert.equal((await admin.publicDomains()).canUse, false);
    await assert.rejects(user.grantPublicDomain({ userId: 3, allowed: true }), { code: "FORBIDDEN" });
    await assert.rejects(root.grantPublicDomain({ userId: 3, allowed: true }), { code: "BAD_REQUEST" });
    await root.grantPublicDomain({ userId: 2, allowed: true });
    assert.equal((await admin.publicDomains()).canUse, true);
    assert.equal((await admin.publicDomains()).canManage, false);
    await root.grantPublicDomain({ userId: 2, allowed: false });
    assert.equal((await admin.publicDomains()).canUse, false);

    const { ingestProxyTraffic, proxyTrafficRows, summarizeProxyTraffic, proxyTrafficCapability } = await import("./httpsProxyTraffic");
    const id = "1".repeat(32);
    const other = "2".repeat(32);
    const epoch = "3".repeat(32);
    const now = Date.parse("2026-12-01T00:05:00+08:00");
    const report = { id, epoch, total: { in: 10, out: 20 }, days: { "2026-11-30": { in: 4, out: 10 }, "2026-12-01": { in: 6, out: 10 } } };
    await ingestProxyTraffic(new Set([id]), [report, { ...report, id: other }], now);
    await ingestProxyTraffic(new Set([id]), [report, { ...report, total: { in: 1, out: 2 }, days: {} }], now);
    assert.equal((await proxyTrafficRows([other])).length, 0);
    await runtime.closeDatabase();
    await connect();
    let totals = summarizeProxyTraffic(await proxyTrafficRows([id]), 1, true, now);
    assert.deepEqual([totals.dayIn, totals.dayOut, totals.monthTotal, totals.lifetime], [6, 10, 16, 30]);
    await ingestProxyTraffic(new Set([id]), [{ ...report, epoch: "4".repeat(32), total: { in: 1, out: 2 },
      days: { "2026-12-01": { in: 1, out: 2 } } }], now);
    totals = summarizeProxyTraffic(await proxyTrafficRows([id]), 1, true, now);
    assert.deepEqual([totals.dayIn, totals.dayOut, totals.monthTotal, totals.lifetime], [7, 12, 19, 33]);
    proxyTrafficCapability(9, false);
    assert.equal(summarizeProxyTraffic([], 9, true).status, "unsupported");
    assert.equal(summarizeProxyTraffic([], 9, true).monthTotal, null);

    const { appliesToProxy } = await import("./httpsProxyDomestic");
    const target = { hostId: 1, publicIp: "11.77.31.21", port: 18443 };
    const allowedProbe = { hostIds: [2], hostScope: "specific", method: "tcping", targetIp: target.publicIp,
      targetPort: target.port, isEnabled: true };
    assert.equal(appliesToProxy(allowedProbe as any, target), true);
    assert.equal(appliesToProxy({ ...allowedProbe, targetIp: "::1" } as any, target), false);
    assert.equal(appliesToProxy({ ...allowedProbe, targetPort: 443 } as any, target), false);
    assert.equal(appliesToProxy({ ...allowedProbe, hostIds: [1] } as any, target), false);
    assert.equal(appliesToProxy({ ...allowedProbe, hostScope: "all" } as any, target), false);

    const { deliverHostEmail, hostEmailEvents } = await import("./hostEmailReminders");
    const host = { id: 10, name: "测试主机", emailRenewalReminderEnabled: true, emailTrafficAlertEnabled: true,
      stoppedAt: new Date(now + 86400_000), renewalReminderDays: 3, lastTrafficReset: new Date(now), trafficLimit: 1000,
      trafficMeasureMode: "outbound", trafficAlertThresholdPercent: 20 };
    const events = hostEmailEvents(host as any, { bytesIn: 5000, bytesOut: 850 }, now, "https://panel.example.test/hosts");
    assert.equal(events.length, 2);
    assert.match(events[1].text, /15\.0%/);
    assert.match(events[0].text, /https:\/\/panel.example.test\/hosts/);
    const send = async () => ({ skipped: false, messageId: "fixture" });
    const mail = { to: "ops@example.test", subject: "test", text: "fixture" };
    const claims = await Promise.all(events.map(async event => {
      const pair = await Promise.all([deliverHostEmail(event.key, mail, now, send), deliverHostEmail(event.key, mail, now, send)]);
      return pair.filter(Boolean).length;
    }));
    assert.deepEqual(claims, [1, 1]);
    await runtime.closeDatabase();
    await connect();
    assert.equal(await deliverHostEmail(events[0].key, mail, now + 600_000, send), false);
    let smtpAttempts = 0;
    const temporary = async () => {
      smtpAttempts++;
      throw Object.assign(new Error("fixture"), { cause: { responseCode: 451 } });
    };
    for (const offset of [0, 60_000, 300_000, 900_000, 1_800_000]) {
      await deliverHostEmail("retry", mail, now + offset, temporary);
    }
    assert.equal(smtpAttempts, 3);
  } finally {
    await runtime.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
