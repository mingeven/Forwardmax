import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import fs from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";

test("encrypted resource creation, readiness and shared DNS ownership", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmx-experience-"));
  const cwd = process.cwd();
  const panelPath = path.join(dir, "panel.db");
  const good = "cover.fixture.example";
  const goodPreset = "www.amd.com";
  const zone = "hy.fixture.example";
  const zoneId = "1".repeat(32);
  const publicIp = "11.77.55.80";
  const goodIP = "11.77.55.81";
  const fakeCloudflare = new Map<string, Record<string, unknown>>();
  let collide = false;
  let cloudWrites = 0;
  let disableDefault = false;
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${good}`,
    "-addext", `subjectAltName=DNS:${good},DNS:${goodPreset},DNS:api.cloudflare.com`, "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
    { stdio: "ignore" });
  const cert = fs.readFileSync(path.join(dir, "cert.pem"));
  const key = fs.readFileSync(path.join(dir, "key.pem"));
  const fixture = https.createServer({ key, cert, minVersion: "TLSv1.3" }, async (req, res) => {
    const url = new URL(req.url!, "https://api.cloudflare.com");
    const reply = (result: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ success: true, result }));
    };
    if (url.pathname.endsWith(zoneId)) return reply({ id: zoneId, name: zone, status: "active" });
    const name = url.searchParams.get("name.exact");
    if (req.method === "GET") {
      if (name?.startsWith("hy2-") && collide) {
        collide = false;
        fakeCloudflare.set(name, { id: "2".repeat(32), name, type: "A", content: "11.77.55.99",
          proxied: false, comment: "forwardmax-https-proxy:" + "3".repeat(32) });
      }
      return reply(name && fakeCloudflare.has(name) ? [fakeCloudflare.get(name)] : []);
    }
    assert.equal(req.method, "POST");
    let body = "";
    for await (const part of req) body += part;
    const record = { ...JSON.parse(body), id: "4".repeat(32) };
    assert.ok(!fakeCloudflare.has(record.name));
    fakeCloudflare.set(record.name, record);
    cloudWrites++;
    reply(record);
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const address = fixture.address() as import("node:net").AddressInfo;

  const originalTls = tls.connect.bind(tls);
  const sni: string[] = [];
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => {
    if (options.servername === "api.cloudflare.com") {
      assert.equal(Number(options.port), address.port);
      return originalTls(options);
    }
    assert.equal(options.minVersion, "TLSv1.3");
    assert.equal(options.rejectUnauthorized, true);
    sni.push(options.servername!);
    return originalTls({ ...options, host: "127.0.0.1", port: address.port, ca: cert });
  });
  const originalRequest = https.request.bind(https);
  t.mock.method(https, "request", (endpoint: URL, options: https.RequestOptions, callback: (response: any) => void) => {
    assert.equal(endpoint.hostname, "api.cloudflare.com");
    assert.equal(options.family, 4);
    return originalRequest({ ...options, hostname: "127.0.0.1", port: address.port, servername: endpoint.hostname,
      path: endpoint.pathname + endpoint.search, ca: cert }, callback);
  });
  syncBuiltinESMExports();
  const lookedUp: string[] = [];
  t.mock.method(Resolver.prototype, "getServers", () => ["127.0.0.1", "::1"]);
  t.mock.method(Resolver.prototype, "setServers", (addresses: string[]) => assert.deepEqual(addresses, ["127.0.0.1"]));
  t.mock.method(Resolver.prototype, "resolve4", async (name: string) => {
    lookedUp.push(name);
    if (name.endsWith(`.${zone}.`)) return [publicIp];
    if (name === "www.apple.com.") throw Object.assign(new Error("fixture DNS failure"), { code: "ENOTFOUND" });
    if (name === "www.intel.com.") return ["127.0.0.1", "::1", publicIp];
    if (name === `${goodPreset}.` && disableDefault) return [];
    return name === "missing.fixture.example." ? [] : [goodIP];
  });
  t.mock.method(Resolver.prototype, "resolve6", async () => []);

  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = panelPath;
  process.env.DATABASE_CONFIG_PATH = path.join(dir, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(dir, "logs");
  const db = await import("./dbRuntime");
  await db.connectDatabase({ type: "sqlite", sqlite: { path: panelPath } });
  try {
    await (await import("./dbSchema")).ensureDatabaseSchema();
    await db.insertAndGetId("users", { id: 1, username: "owner", password: "unused", role: "admin" });
    const { realityRouter } = await import("./routers/reality");
    const { realityPresets, realitySites } = await import("./realitySites");
    const state = await import("./realityService");
    const { savePlatformDomain } = await import("./httpsProxyDomains");
    const root = realityRouter.createCaller({ user: { id: 1, role: "admin" }, req: { secure: true, headers: {} }, res: {} } as any);
    const agent = { realityVersion: 1, hysteriaVersion: 1, realitySetupVersion: 1 };
    const base = { userId: 1, ip: publicIp, agentVersion: "2.2.228", isOnline: true, lastHeartbeat: new Date() };
    for (const [index, fields] of [
      {}, { agentVersion: "2.2.220" }, { isOnline: false }, {}, { blockTls: true }, { ip: "127.0.0.1" },
    ].entries()) await db.insertAndGetId("hosts", { ...base, ...fields, id: index + 1, name: "fixture-" + index });
    await state.realityPresence(1, agent);
    state.recordRealityEnrollment(1, true);
    state.recordRealityEnrollment(4, false);
    process.chdir(dir);
    assert.equal((await root.hosts({ protocol: "reality" })).bundled, false);
    for (const [version, component] of [["26.11.9", "xray"], ["2.14.0", "hysteria"]]) {
      const folder = path.join(dir, "agent-assets", `v${version}`);
      fs.mkdirSync(folder, { recursive: true });
      for (const arch of ["amd64", "arm64"]) fs.writeFileSync(path.join(folder, `forwardmax-${component}-linux-${arch}`), Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    }
    const hosts = await root.hosts({ protocol: "hysteria" });
    assert.equal(hosts.bundled, true);
    const issue = (id: number) => hosts.hosts.find(host => host.id === id)?.issue ?? "";
    assert.equal(issue(1), "");
    assert.match(issue(2), /版本过低/);
    assert.match(issue(3), /离线/);
    assert.match(issue(4), /接入方式/);
    assert.match(issue(5), /协议过滤/);
    assert.match(issue(6), /缺少公网 IPv4/);

    const resource = { name: "自动站点", hostId: 1, rateMbps: 0, protocol: "reality" as const };
    assert.deepEqual(await realitySites(), []);
    assert.deepEqual((await root.sites()).filter(site => site.preset && site.enabled).map(site => site.serverName), [
      "www.nvidia.com", "www.amd.com", "www.apple.com", "www.intel.com",
    ]);
    const { realitySetupPresence } = await import("./realitySetup");
    const withNodeChecks = async <T>(action: Promise<T>, portsAvailable = true) => {
      let correcting = false;
      const timer = setInterval(async () => {
        if (correcting) return;
        correcting = true;
        try {
          const requests = realitySetupPresence(1, agent);
          const fake = requests.map(({ id }) => ({ id, ok: true }));
          realitySetupPresence(22, { ...agent, realitySetupResults: fake });
          assert.deepEqual(realitySetupPresence(1, agent), requests);
          const actual = await Promise.all(requests.map(async request => ({ id: request.id,
            ok: "serverName" in request ? await new Promise<boolean>(resolve => {
              const socket = tls.connect({ host: request.address, port: 443, servername: request.serverName,
                minVersion: "TLSv1.3", rejectUnauthorized: true });
              socket.on("error", () => resolve(false));
              socket.on("secureConnect", () => { socket.destroy(); resolve(true); });
            }) : portsAvailable,
          })));
          realitySetupPresence(1, { ...agent, realitySetupResults: actual });
        } finally { correcting = false; }
      }, 15);
      try { return await action; } finally { clearInterval(timer); }
    };
    await withNodeChecks(root.createResource(resource));
    const existing = (await root.listResources())[0];
    assert.equal(existing.serverName, goodPreset);
    assert.equal(existing.coverIP, goodIP);
    assert.ok(Number(existing.coverCheckedAt) > 0);
    assert.deepEqual(new Set(lookedUp), new Set(realityPresets.map(name => name + ".")));
    assert.ok(sni.includes("www.nvidia.com") && sni.includes(goodPreset));
    disableDefault = true;
    await assert.rejects(withNodeChecks(root.createResource({ ...resource, name: "没有可用候选" })), error => {
      const message = (error as Error).message;
      assert.match(message, /www\.apple\.com · IPv4 DNS 查询失败（ENOTFOUND）/);
      assert.match(message, /www\.intel\.com · 地址不可用/);
      assert.match(message, /www\.amd\.com · 没有 IPv4 A 记录/);
      assert.match(message, /www\.nvidia\.com · 入口未通过 TLS 1\.3 或证书校验/);
      return true;
    });
    assert.equal((await root.listResources()).length, 1);
    disableDefault = false;
    const rule = await root.createRule({ protocol: "reality", resourceId: existing.id, name: "原有规则", port: 18443, targetIP: "11.77.55.84", targetPort: 8081 });
    const desired = (await state.realityPresence(1, agent))?.rules.find(row => row.id === rule.id);
    assert.ok(desired && "privateKey" in desired && desired.privateKey &&
      "uuid" in desired && desired.uuid && "shortID" in desired && desired.shortID);
    await state.realityPresence(1, { ...agent, realityReports: [{ id: rule.id, revision: 1, phase: "running" }] });
    const connection = await root.connection(rule);
    assert.ok(connection.protocol === "reality" && connection.uuid && connection.publicKey && connection.shortID);
    await withNodeChecks(root.createResource({ ...resource, name: "手选内置候选", site: { mode: "preset", serverName: goodPreset } }));
    await assert.rejects(withNodeChecks(root.createResource({ ...resource, site: { mode: "custom", serverName: "wrong-name.fixture.example" } })), /所选站点不可用/);
    await withNodeChecks(root.createResource({ ...resource, name: "手动站点", site: { mode: "custom", serverName: good } }));
    assert.ok(sni.includes(good) && sni.includes("wrong-name.fixture.example"));
    const previousDNS = lookedUp.length;
    await withNodeChecks(root.createResource({ ...resource, name: "固定 Target 与 SNI", manual: { coverIP: goodIP, serverName: good } }));
    assert.equal(lookedUp.length, previousDNS);
    assert.deepEqual(await root.connection(rule), connection);
    assert.deepEqual((await root.listResources()).find(row => row.id === existing.id && row.protocol === "reality"), existing);

    const zoneKey = Number(await savePlatformDomain({ domain: zone, zoneId, enabled: true, token: "test-only-cloudflare-token" }));
    collide = true;
    assert.equal((await root.createResource({ ...resource, protocol: "hysteria", platform: { id: zoneKey } })).dnsError, null);
    const hy = (await root.listResources()).filter(row => row.protocol === "hysteria");
    assert.equal(hy.length, 1);
    assert.match(hy[0].serverName, /^hy2-[0-9a-f]{12}\.hy\.fixture\.example$/);
    assert.equal(hy[0].pendingDNS, false);
    assert.equal(cloudWrites, 1);
    assert.equal(fakeCloudflare.size, 2);
    const written = fakeCloudflare.get(hy[0].serverName);
    assert.equal(written?.content, publicIp);
    assert.equal(written?.proxied, false);
    assert.match(String(written?.comment), /^forwardmax-hysteria:[0-9a-f]{32}$/);
    const hyRule = await root.createRule({ protocol: "hysteria", resourceId: hy[0].id, name: "QUIC", port: 18443, targetIP: "11.77.55.84", targetPort: 8081 });
    await state.realityPresence(1, { ...agent, realityReports: [{ id: hyRule.id, revision: 1, phase: "running" }] });
    const hyConnection = await root.connection(hyRule);
    assert.ok(hyConnection.protocol === "hysteria" && hyConnection.password.length === 43);
    await root.createResource({ ...resource, name: "免域名", protocol: "hysteria", privateCA: true });
    const privateResource = (await root.listResources()).find(row => row.privateCA)!;
    assert.ok(privateResource.serverName.endsWith(".invalid"));
    const ports = await import("./repositories/tunnelRepository");
    const hop = { protocol: "hysteria" as const, resourceId: privateResource.id, name: "跳跃", port: 20000, hopPorts: 4,
      targetIP: "11.77.55.84", targetPort: 8081 };
    await assert.rejects(withNodeChecks(root.createRule(hop), false), /无法同时绑定/);
    assert.equal(await ports.isPortUsedOnHost(1, 20002, undefined, "udp"), false);
    const hopped = await withNodeChecks(root.createRule(hop));
    assert.equal(await ports.isPortUsedOnHost(1, 20002, undefined, "udp"), true);
    assert.equal(await ports.isPortUsedOnHost(1, 20002, undefined, "tcp"), false);
    await assert.rejects(root.createRule({ ...hop, port: 20002 }), /20002.*端口已被占用/);
    const configured = (await state.realityPresence(1, agent))?.rules.find(row => row.id === hopped.id);
    assert.ok(configured && "hopPorts" in configured && configured.hopPorts === 4 && "privateCA" in configured && configured.privateCA);
    await root.changeRule({ id: hopped.id, action: "stop" });
    await state.realityPresence(1, { ...agent, realityReports: [{ id: hopped.id, revision: 2, phase: "stopped" }] });
    assert.equal(await ports.isPortUsedOnHost(1, 20002, undefined, "udp"), false);
    assert.deepEqual(await root.connection(rule), connection);
    assert.equal((await root.listRules()).find(row => row.id === rule.id)?.runtime, null);
    const evidence = { protocol: "vless-reality", kernel: "Xray", version: "26.11.9",
      address: "11.77.55.80", port: 18443, configured: true, started: false, listening: false, handshake: true, targetConnected: false };
    await state.realityPresence(1, { ...agent, realityReports: [{ id: rule.id, revision: 1, phase: "error", runtime: evidence }] });
    assert.deepEqual((await root.listRules()).find(row => row.id === rule.id)?.runtime, evidence);
    await root.updateResource({ protocol: "reality", id: existing.id, name: "资源新名称" });
    await assert.rejects(root.updateResource({ protocol: "reality", id: existing.id, enabled: false }), /请先停止/);
    await assert.rejects(root.updateResource({ protocol: "reality", id: existing.id, rateMbps: 25 }), /请先停止/);
    await state.realityPresence(1, { ...agent, realityReports: [{ id: rule.id, revision: 1, phase: "running" }] });
    await root.updateRule({ id: rule.id, name: "规则新名称", port: rule.port, targetIP: "11.77.55.84", targetPort: 8081 });
    assert.deepEqual(await root.connection(rule), connection);
    await db.executeRaw('UPDATE "hosts" SET "portRangeStart" = 23015, "portRangeEnd" = 23016 WHERE "id" = 1');
    const random = { protocol: "reality" as const, resourceId: existing.id, name: "随机端口",
      targetIP: "11.77.55.84", targetPort: 8443 };
    await db.executeRaw(`CREATE TRIGGER reject_fixture_random BEFORE INSERT ON reality_rules
      BEGIN SELECT RAISE(ABORT, 'fixture port transaction abort'); END`);
    await assert.rejects(root.createRule(random), /fixture port transaction abort/);
    await db.executeRaw("DROP TRIGGER reject_fixture_random");
    const allocated = await Promise.all([root.createRule(random), root.createRule(random)]);
    assert.deepEqual(allocated.map(row => row.port).sort(), [23015, 23016]);
    await assert.rejects(root.createRule(random), /没有可用 TCP 端口/);
    await assert.rejects(root.createRule({ ...random, port: 23015 }), /端口已被占用/);
    await assert.rejects(root.createRule({ ...random, port: 23017 }), /允许|范围/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.chdir(cwd);
    await db.closeDatabase();
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
