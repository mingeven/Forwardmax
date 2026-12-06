import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { cloudflareFixture, phase02Domain, phase02SmtpDomain, phase02Token, phase02ZoneId } from "./https-proxy-phase02-fixture.mjs";
import { retry } from "./phase031-workload.mjs";

const [image, evidence, source] = process.argv.slice(2);
assert.ok(image && evidence && /^[0-9a-f]{40}$/.test(source));
const run = promisify(execFile);
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 35_000 }).trim();
const fixture = mkdtempSync(join(tmpdir(), "fmx-https-proxy-"));
const prefix = "fmx-https-" + randomBytes(4).toString("hex");
const network = prefix + "-net";
const nodes = [];
// The connector requires globally routable IPv4 syntax. These addresses
// exist only as fixtures on the explicitly internal bridge below.
const subnet = "11.77.31.";
const panelDomain = "panel.fixture.example";
const proxyDomain = "sg01.proxy.fixture.example";
const panelIP = subnet + "11";
const nodeIP = subnet + "21";
const targetIP = subnet + "31";
const dnsIP = subnet + "41";
const proxyPort = 18443;
const admin = { username: "proxy-phase01@fixture.invalid", password: randomBytes(24).toString("hex") };
const unrelated = { username: "unrelated@fixture.invalid", password: randomBytes(24).toString("hex") };
const wanted = { username: "fixture@proxy", password: "safe:password@#?%+" };
const arch = process.arch === "arm64" ? "arm64" : "amd64";
const state = "/var/lib/forwardx-agent/https-proxy";
const phase02 = process.env.FORWARDMAX_HTTPS_PROXY_PHASE02 === "1";
const previousPanel = process.env.FORWARDMAX_RETIRE_PREVIOUS;
const previousSource = "875352ec7ccb5774be011b972d97406bd7781110";
assert.ok(!previousPanel || phase02);
const panelVolume = prefix + "-data";
const finalAcceptance = phase02 && process.env.FORWARDMAX_FINAL_ACCEPTANCE === "1";
const resourceFlags = finalAcceptance ? ["--cpus", "2", "--memory", "1g", "--memory-swap", "1g"] : [];
const v2rayNBinary = process.env.FORWARDMAX_V2RAYN_BINARY;
const sharedLink = join(fixture, "v2rayn-link");
let v2rayN;
let phase02Lifetime = 0;
let cookie = "";
let stage = "fixture setup";
let retained;
let agent;
let gateway;
const record = (check, data = {}) => {
  appendFileSync(join(evidence, "https-proxy-acceptance.jsonl"), JSON.stringify({ ...data, check, source }) + "\n");
  console.log(check);
};

function dnsFixture(cloudflare) {
  const server = require("node:dgram").createSocket("udp4");
  const [bind, proxy, panel, target, zone, token] = process.argv.slice(1);
  const records = zone && token ? cloudflare(bind, proxy, zone, token) : new Map();
  const entries = { "sg01.proxy.fixture.example": [proxy], "wrong.proxy.fixture.example": [target],
    "ipv6.proxy.fixture.example": [proxy, "::1"], "panel.fixture.example": [panel],
    "api.ipify.org": [target], "origin.fixture.example": [target], "api.cloudflare.com": [bind], "mail.fixture.example": [bind] };
  server.on("message", (packet, rinfo) => {
    try {
      if (packet.readUInt16BE(4) !== 1) return;
      let end = 12, labels = [];
      while (packet[end]) {
        const count = packet[end++];
        if (count > 63 || end + count > packet.length) return;
        labels.push(packet.subarray(end, end + count).toString("ascii"));
        end += count;
      }
      const recordType = packet.readUInt16BE(end + 1);
      const name = labels.join(".");
      const managed = [...records.values()].find(record => record.name === name);
      const found = managed ? [managed.content] : entries[name];
      const ip = recordType === 1 ? found?.[0] : recordType === 28 ? found?.[1] : undefined;
      const answer = !ip ? Buffer.alloc(0) : Buffer.concat([
        Buffer.from([0xc0, 0x0c, 0, recordType, 0, 1, 0, 0, 0, 1, 0, recordType === 1 ? 4 : 16]),
        recordType === 1 ? Buffer.from(ip.split(".").map(Number)) : Buffer.from("00000000000000000000000000000001", "hex"),
      ]);
      const response = Buffer.concat([packet.subarray(0, end + 5), answer]);
      response.writeUInt16BE(found ? 0x8180 : 0x8183, 2);
      response.writeUInt16BE(ip ? 1 : 0, 6);
      response.writeUInt16BE(0, 8);
      response.writeUInt16BE(0, 10);
      server.send(response, rinfo.port, rinfo.address);
    } catch {}
  });
  server.bind(53, bind);
}

function gatewayFixture() {
  const http = require("node:http");
  const fs = require("node:fs");
  const https = require("node:https");
  const upstream = process.argv[1];
  const gateway = (browserOnly) => (req, res) => {
    const forward = http.request({ host: upstream, port: 3000, method: req.method, path: req.url,
      headers: { ...req.headers, "x-forwarded-proto": "https", connection: "close" } }, reply => {
      // Browser capture runs against a disposable HTTP ingress. Direct API
      // and the real Agent use the CA-verified HTTPS ingress on port 4443.
      if (browserOnly && reply.headers["set-cookie"]) {
        reply.headers["set-cookie"] = reply.headers["set-cookie"].map(cookie => cookie.replace(/; Secure/gi, ""));
      }
      if (req.url.startsWith("/api/agent/")) {
        console.log(req.method, req.url.split("?")[0], reply.statusCode,
          reply.headers["x-forwardx-agent-auth-result"] || "");
      }
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    forward.on("error", () => res.writeHead(502).end());
    req.pipe(forward);
  };
  const tls = { cert: fs.readFileSync("/fixture/panel.crt"), key: fs.readFileSync("/fixture/panel.key") };
  https.createServer(tls, gateway(false)).listen(4443, "0.0.0.0");
  http.createServer(gateway(true)).listen(3080, "0.0.0.0");
}
function targetFixture() {
  const http = require("node:http");
  const fs = require("node:fs");
  const https = require("node:https");
  const net = require("node:net");
  https.createServer({ cert: fs.readFileSync("/fixture/target.crt"), key: fs.readFileSync("/fixture/target.key") },
    (req, res) => res.end(req.socket.remoteAddress)).listen(443, "0.0.0.0");
  http.createServer((req, res) => {
    if (req.headers["proxy-authorization"]) return res.writeHead(500).end();
    res.end("isolated HTTP origin");
  }).listen(80, "0.0.0.0");
  net.createServer(socket => socket.pipe(socket)).listen(15000, "0.0.0.0");
  const udp = require("node:dgram").createSocket("udp4");
  udp.on("message", (data, peer) => udp.send(data, peer.port, peer.address));
  udp.bind(15000, "0.0.0.0");
}

function container(name, ip, options, command = [], containerImage = image) {
  const fullName = prefix + "-" + name;
  nodes.push(fullName);
  docker("run", "-d", "--name", fullName, "--network", network, "--ip", ip,
    ...options, containerImage, ...command);
  return fullName;
}
function footprint() {
  const fs = require("node:fs");
  const read = file => fs.readFileSync(file, "utf8").trim();
  const cg = file => read("/sys/fs/cgroup/" + file);
  const map = file => Object.fromEntries(cg(file).split("\n").map(line => line.split(/\s+/)).map(([key, value]) => [key, Number(value)]));
  const [quota, period] = cg("cpu.max").split(/\s+/).map(Number);
  const sqlite = Object.fromEntries(["", "-wal", "-shm"].map(suffix => {
    const name = "forwardx.db" + suffix;
    return [name, fs.existsSync("/data/" + name) ? fs.statSync("/data/" + name).size : 0];
  }));
  console.log(JSON.stringify({
    at: Date.now(), cpuLimit: quota / period, memoryLimit: Number(cg("memory.max")), swapLimit: Number(cg("memory.swap.max")),
    cpuUsageUsec: map("cpu.stat").usage_usec, currentBytes: Number(cg("memory.current")),
    peakBytes: Number(cg("memory.peak")), rssKiB: Number(read("/proc/1/status").match(/^VmRSS:\s+(\d+) kB$/m)?.[1]),
    openFDs: fs.readdirSync("/proc/1/fd").length, oomKill: map("memory.events").oom_kill, sqlite,
  }));
}

function sampleContainer(instance) {
  const result = JSON.parse(docker("exec", "-u", "0", instance, "node", "-e", "(" + footprint.toString() + ")()"));
  assert.deepEqual([result.cpuLimit, result.memoryLimit, result.swapLimit, result.oomKill], [2, 1024 ** 3, 0, 0]);
  assert.ok(result.rssKiB > 0 && result.openFDs > 0);
  return result;
}
const useFixture = ["--mount", "type=bind,src=" + fixture + ",dst=/fixture,readonly"];
const resolver = join(fixture, "resolv.conf");
writeFileSync(resolver, "nameserver " + dnsIP + "\noptions timeout:1 attempts:2\n");
const useIPv4DNS = ["--mount", "type=bind,src=" + resolver + ",dst=/etc/resolv.conf,readonly"];
async function insideCurl(args) {
  return run("docker", ["exec", gateway, "curl", ...args], { encoding: "utf8", timeout: 24_000 })
    .catch(error => { throw new Error(String(error.stderr || "isolated curl failed").trim()); });
}
function cert(name, domains) {
  const extra = join(fixture, name + ".ext");
  writeFileSync(extra, "subjectAltName=" + domains.map(value => "DNS:" + value).join(",") + "\nextendedKeyUsage=serverAuth\n");
  const args = (items) => execFileSync("openssl", items, { cwd: fixture, stdio: "ignore" });
  args(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=" + domains[0], "-out", name + ".csr", "-keyout", name + ".key"]);
  args(["x509", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "60", "-extfile", extra, "-out", name + ".crt"]);
}

const httpsClient = ["-q", "-4sS", "--noproxy", "*", "--connect-timeout", "2", "--max-time", "18", "--cacert", "/fixture/ca.pem",
  "--resolve", `${panelDomain}:4443:127.0.0.1`];
async function rpc(route, input, mutation = false, expected = 200) {
  const args = [...httpsClient, "-i", "-H", "content-type: application/json"];
  if (cookie) args.push("-H", "cookie: " + cookie);
  if (mutation) args.push("--data-binary", JSON.stringify({ json: input ?? null }));
  const suffix = !mutation && input ? "?input=" + encodeURIComponent(JSON.stringify({ json: input })) : "";
  const { stdout } = await insideCurl([...args, `https://${panelDomain}:4443/api/trpc/${route}${suffix}`])
    .catch(error => { throw new Error(route + ": " + error.message); });
  const boundary = stdout.indexOf("\r\n\r\n");
  const headers = stdout.slice(0, boundary);
  const data = JSON.parse(stdout.slice(boundary + 4));
  assert.equal(Number(headers.split(" ")[1]), expected, route + " " + (data.error?.json?.message ?? ""));
  const responseCookie = [...headers.matchAll(/^set-cookie: ([^;]+);/gmi)].at(-1)?.[1];
  if (responseCookie) cookie = responseCookie;
  return data.result?.data?.json;
}
const post = (route, input, expected) => rpc(route, input, true, expected);
const login = async who => { cookie = ""; await post("auth.login", who); };
const list = () => rpc("httpsProxy.list");
const lifecycle = (id, action) => post("httpsProxy.lifecycle", { id, action });
const browser = async (mode, capture = false) => {
  await run(process.execPath, ["scripts/test-panel-help.mjs", image, evidence, `http://${panelIP}:3080`],
    { env: { ...process.env, FORWARDMAX_BROWSER_FIXTURE_ADMIN: JSON.stringify(admin), FORWARDMAX_BROWSER_HTTPS_PROXY: mode,
      FORWARDMAX_BROWSER_PROXY_CREDENTIALS: JSON.stringify(wanted),
      ...(mode === "share" && { FORWARDMAX_V2RAYN_LINK_FILE: sharedLink, FORWARDMAX_V2RAYN_SCREENSHOT: capture ? "1" : "0" }) }, timeout: 55_000 });
};
const curlProxy = (target, creds = wanted) => insideCurl([
  "-q", "-4sS", "--max-time", "8", "--noproxy", "", "--proxy-cacert", "/fixture/ca.pem", "--cacert", "/fixture/ca.pem",
  "--proxy", `https://${proxyDomain}:${proxyPort}`, "--resolve", `${proxyDomain}:${proxyPort}:${nodeIP}`,
  ...(creds ? ["--proxy-user", creds.username + ":" + creds.password] : []), "-w", "\n%{http_code}", target,
]).then(output => output.stdout.trim());

async function proveRetained() {
  const message = randomBytes(8).toString("hex");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("existing GOST TCP echo timed out")), 3000);
    retained.once("data", data => {
      clearTimeout(timer);
      try { assert.equal(data.toString(), message); resolve(); } catch (error) { reject(error); }
    });
    retained.write(message);
  });
}

try {
  docker("network", "create", "--internal", "--subnet", subnet + "0/24", network);
  assert.equal(docker("network", "inspect", "--format", "{{.Internal}}/{{.EnableIPv6}}", network), "true/false");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "90",
    "-subj", "/CN=Forwardmax isolated fixture CA", "-keyout", "ca.key", "-out", "ca.pem"], { cwd: fixture, stdio: "ignore" });
  cert("panel", [panelDomain]);
  cert("proxy", [proxyDomain]);
  cert("target", ["api.ipify.org", "origin.fixture.example"]);
  if (phase02) cert("services", ["api.cloudflare.com", phase02SmtpDomain]);
  container("dns", dnsIP, phase02 ? useFixture : [], ["node", "-e", "(" + dnsFixture.toString() + ")(" + cloudflareFixture.toString() + ")",
    dnsIP, nodeIP, panelIP, targetIP, ...(phase02 ? [phase02ZoneId, phase02Token] : [])]);
  if (previousPanel) docker("volume", "create", panelVolume);
  const panelOptions = [...resourceFlags, ...useFixture, ...useIPv4DNS,
    "-e", "NODE_EXTRA_CA_CERTS=/fixture/ca.pem", "-e", "DATABASE_TYPE=sqlite", "-e", "FORWARDX_TRUST_PROXY=1",
    ...(previousPanel ? ["--mount", `type=volume,src=${panelVolume},dst=/data`] : [])];
  let panel = container("panel", subnet + "12", panelOptions, [], previousPanel || image);
  const panelSource = () => docker("inspect", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', panel);
  assert.equal(panelSource(), previousPanel ? previousSource : source);
  gateway = container("gateway", panelIP, useFixture, ["node", "-e", "(" + gatewayFixture.toString() + ")()", subnet + "12"]);
  container("origin", targetIP, useFixture, ["node", "-e", "(" + targetFixture.toString() + ")()"]);

  stage = "start exact-source panel through IPv4";
  await retry(async () => {
    const result = await insideCurl(["-q", "-4sSf", "--connect-timeout", "2", "--max-time", "3",
      `http://${subnet}12:3000/api/database-health`]);
    const { state: databaseState } = JSON.parse(result.stdout);
    assert.ok(["healthy", "not_configured"].includes(databaseState), "unexpected database state: " + databaseState);
  }, 18, 350);
  record("isolated-panel-started");
  stage = "TLS gateway and SQLite setup";
  await retry(() => rpc("setup.status"), 15, 500);
  await post("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
  await post("setup.createAdmin", { email: admin.username, password: admin.password, name: "HTTPS 代理验收" });
  await login(admin);
  await post("users.create", { ...unrelated, name: "无主机授权" });
  if (phase02) {
    stage = "SMTP configuration and actual test message over IPv4 TLS";
    await post("system.updateSettings", { email: { enabled: true, host: phase02SmtpDomain, port: 2465, security: "implicit-tls", from: "panel@fixture.example" } });
    await post("system.saveHostOperationsEmail", { recipients: "ops@fixture.example" });
    await post("system.sendTestEmail", { to: "ops@fixture.example" });
    record("phase02-isolated-smtp-tls-test-message");
  }
  stage = "register the real Agent over verified IPv4 HTTPS";
  const discovery = await post("agentTokens.configureDiscovery", { enabled: true });
  const { stdout: registered } = await insideCurl([...httpsClient, "-f", "-H", "content-type: application/json",
    "-H", "authorization: Bearer " + discovery.key, "--data-binary",
    JSON.stringify({ registrationId: randomBytes(32).toString("hex"), hostname: "proxy-node" }),
    `https://${panelDomain}:4443/api/agent/discover`]);
  const { token } = JSON.parse(registered);
  assert.match(token, /^[a-f0-9]{64}$/);
  writeFileSync(join(fixture, "agent.json"), JSON.stringify({ token, panelUrl: `https://${panelDomain}:4443`, interval: 10 }), { mode: 0o600 });
  agent = container("agent", nodeIP, [...resourceFlags, ...useFixture, ...useIPv4DNS, "--add-host", panelDomain + ":" + panelIP,
    "-e", "SSL_CERT_FILE=/fixture/ca.pem"],
    ["sh", "-ec", `install -D -m 600 /fixture/agent.json /etc/forwardx/agent/config.json
      exec /app/dist/agent/forwardx-agent-linux-${arch} -config /etc/forwardx/agent/config.json`], previousPanel || image);
  await retry(() => docker("exec", agent, "curl", "-q", "-4fsS", "--noproxy", "*", "--max-time", "3",
    "--cacert", "/fixture/ca.pem", `https://${panelDomain}:4443/api/database-health`), 12, 400);
  const host = await retry(async () => {
    const hosts = await rpc("httpsProxy.hosts");
    const ready = hosts.find(row => row.name === "proxy-node" && row.ipv4 === nodeIP && row.ready);
    assert.ok(ready, "HTTPS proxy host readiness: " + JSON.stringify(hosts));
    return ready;
  }, 35, 650);
  record("real-agent-enrolled-over-ipv4-https", { hostId: host.id });
  const initialFootprint = finalAcceptance ? { panel: sampleContainer(panel), agent: sampleContainer(agent) } : null;
  if (initialFootprint) {
    record("final-small-container-start", initialFootprint);
    await new Promise(resolve => setTimeout(resolve, 10_000));
    record("final-small-container-control-only", { panel: sampleContainer(panel), agent: sampleContainer(agent) });
  }
  if (phase02) {
    const stoppedAt = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    await post("hosts.update", { id: host.id, stoppedAt, trafficLimit: 1000000, emailRenewalReminderEnabled: true, emailTrafficAlertEnabled: true });
    // Seed prior billed host usage in the isolated fixture. This does not feed the independent proxy meter.
    docker("exec", panel, "node", "-e", `const db=require("better-sqlite3")("/data/forwardx.db");
      db.pragma("busy_timeout = 2000");
      db.prepare('INSERT INTO host_traffic_counters ("hostId", "bytesIn", "bytesOut") VALUES (?, ?, ?) ON CONFLICT ("hostId") DO UPDATE SET "bytesIn" = excluded."bytesIn", "bytesOut" = excluded."bytesOut"').run(Number(process.argv[1]), 350000, 550000);`, String(host.id));
    const createdConfig = await post("httpsProxy.savePublicDomain", { domain: phase02Domain, zoneId: phase02ZoneId, token: phase02Token, enabled: true });
    await post("httpsProxy.testPublicDomain", { id: createdConfig });
    const rights = await rpc("httpsProxy.publicDomains");
    assert.equal(rights.canManage, true);
    assert.ok(!JSON.stringify(rights).includes(phase02Token));
  }

  stage = "existing GOST stream and detection cases";
  docker("exec", "-d", agent, `/app/dist/agent/forwardx-runtime-linux-${arch}`, "-L", `tcp://0.0.0.0:20100/${targetIP}:15000`);
  retained = await retry(() => new Promise((resolve, reject) => {
    const socket = connect({ host: nodeIP, port: 20100, family: 4 });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  }), 12, 500);
  await proveRetained();
  if (finalAcceptance) {
    docker("exec", "-d", agent, `/app/dist/agent/forwardx-runtime-linux-${arch}`, "-L", `udp://0.0.0.0:20101/${targetIP}:15000`);
    await retry(() => assert.equal(docker("exec", gateway, "node", "-e",
      `const socket=require("node:dgram").createSocket("udp4");
       const expiry=setTimeout(()=>{socket.close();process.exitCode=1},1500);
       socket.once("message",reply=>{clearTimeout(expiry);console.log(reply.toString());socket.close()});
       socket.send(Buffer.from("ipv4-udp"),20101,"${nodeIP}");`), "ipv4-udp"), 5, 300);
    record("final-gost-ipv4-udp-echo");
  }
  const config = { hostId: host.id, domain: proxyDomain, port: proxyPort };
  assert.equal((await post("httpsProxy.preflight", { ...config, domain: "wrong.proxy.fixture.example" })).error, "dns_a_mismatch");
  assert.equal((await post("httpsProxy.preflight", { ...config, domain: "ipv6.proxy.fixture.example" })).error, "dns_aaaa");
  assert.equal((await post("httpsProxy.preflight", { ...config, port: 20100 })).error, "listener_unavailable");
  record("wrong-a-aaaa-and-occupied-node-port-blocked");

  stage = "actual browser creation and independent service configuration";
  await browser("create");
  await login(admin);
  const [created] = await list();
  assert.ok(created && created.domain === proxyDomain && created.port === proxyPort && created.desired === "enabled");
  assert.ok(!("credential" in created) && !("password" in created));
  assert.deepEqual(await post("httpsProxy.reveal", { id: created.id }), wanted);
  await retry(() => assert.ok(docker("exec", agent, "test", "-f", `${state}/${created.id}/config.json`) === ""), 15, 500);
  await lifecycle(created.id, "stop");
  await retry(async () => assert.equal((await list())[0].phase, "stopped"), 20, 600);
  const bundle = join(fixture, "test-proxy-bundle.pem");
  writeFileSync(bundle, readFileSync(join(fixture, "proxy.crt"), "utf8") + readFileSync(join(fixture, "proxy.key"), "utf8"), { mode: 0o600 });
  // Install a local CA-signed fixture certificate only after observing a
  // real queued deployment. The child still verifies trust and hostname.
  docker("cp", bundle, agent + ":" + state + "/" + created.id + "/production.pem");
  assert.equal(docker("exec", agent, "stat", "-c", "%a", `${state}/${created.id}/production.pem`), "600");
  await lifecycle(created.id, "start");
  await retry(async () => {
    const [row] = await list();
    assert.ok(row.phase === "running", JSON.stringify({ phase: row.phase, checkError: row.checkError, error: row.error }));
    assert.equal(row.egressIp, nodeIP);
  }, 25, 700);
  record("real-panel-created-and-verified-proxy-with-isolated-ca", { egress: nodeIP, ca: "isolated-fixture-ca" });

  stage = "real HTTP and CONNECT requests, TLS and credentials";
  assert.equal(await curlProxy("http://origin.fixture.example"), "isolated HTTP origin\n200");
  assert.equal(await curlProxy("https://api.ipify.org"), nodeIP + "\n200");
  assert.equal(await curlProxy("http://origin.fixture.example", null), "Proxy authentication required\n\n407");
  assert.ok((await curlProxy("http://origin.fixture.example", { ...wanted, password: "bad" })).endsWith("\n407"));
  for (const target of ["http://169.254.169.254", "http://127.0.0.1", "http://10.0.0.1", "http://[::1]"]) {
    assert.ok((await curlProxy(target)).endsWith("\n502"));
  }
  await proveRetained();
  await browser("running");
  record("curl-verified-outer-and-inner-tls-ipv4-auth-and-target-denial");

  if (previousPanel) {
    stage = "start a real HY2 listener on v2.3.328 before upgrading the panel";
    await login(admin);
    const protocol = "hysteria";
    const legacyPort = 21123;
    const clientEntries = { enabled: true, defaultIndex: 0, entries: [
      { label: "电信", address: nodeIP, enabled: true },
      { label: "联通", address: "11.77.31.85", enabled: true },
      { label: "移动", address: "11.77.31.86", enabled: true },
      { label: "智能解析", address: "iepl.fixture.example", enabled: true },
    ] };
    await post("hosts.update", { id: host.id, clientEntries });

    await post("reality.createResource", {
      hostId: host.id, protocol, name: "retirement-fixture", privateCA: true, rateMbps: 0,
    });
    const [domain] = (await rpc("httpsProxy.publicDomains")).domains;
    const registeredDNS = await post("reality.createResource", {
      hostId: host.id, protocol, name: "retirement-dns", platform: { id: domain.id, prefix: "legacy-hy2" }, rateMbps: 0,
    });
    assert.equal(registeredDNS.dnsError, null);
    const oldResources = await rpc("reality.listResources");
    const dnsResource = oldResources.find(row => row.name === "retirement-dns");
    assert.ok(dnsResource?.platform && !dnsResource.pendingDNS);
    const oldResource = oldResources.find(row => row.name === "retirement-fixture");
    assert.ok(oldResource);
    const oldRule = await post("reality.createRule", {
      protocol, resourceId: oldResource.id, name: "legacy QUIC", port: legacyPort,
      targetIP, targetPort: 15000,
    });
    const hexPort = legacyPort.toString(16).toUpperCase().padStart(4, "0");
    const occupied = () => docker("exec", agent, "cat", "/proc/net/udp").split("\n")
      .some(line => line.trim().split(/\s+/)[1]?.endsWith(":" + hexPort));
    const desiredFile = "/var/lib/forwardx-agent/vless-reality/rules/" + oldRule.id + "/desired.json";
    await retry(() => assert.ok(occupied(), "old Agent did not open its HY2 UDP port"), 35, 650);
    assert.match(docker("exec", agent, "cat", desiredFile), /"state":"enabled"/);
    record("v23328-old-agent-native-hy2-listener", { port: legacyPort, previousSource });

    stage = "upgrade v2.3.328 SQLite with a disconnected old Agent and retained services";
    docker("pause", agent);
    try {
      docker("rm", "-f", panel);
      panel = container("upgraded-panel", subnet + "12", panelOptions);
      assert.equal(panelSource(), source);
      await retry(() => rpc("setup.status"), 25, 500);
      await login(admin);
      const savedHost = (await rpc("hosts.list")).find(row => row.id === host.id);
      assert.deepEqual(JSON.parse(savedHost.clientEntryAddresses), clientEntries);
      const beforeRetirement = await rpc("legacyForwarding.status");
      assert.ok(beforeRetirement.rules.some(row => row.ruleKey === oldRule.id && row.state === "enabled"));
      await post("legacyForwarding.retireRule", { protocol, id: oldRule.id });
      await post("legacyForwarding.archiveResource", { protocol, id: Number(oldResource.id) }, 412);
      assert.ok((await rpc("legacyForwarding.status")).rules.some(row => row.ruleKey === oldRule.id && row.state === "delete"));
      record("v23328-upgrade-reserves-unacknowledged-offline-listener");
    } finally {
      docker("unpause", agent);
    }

    stage = "verify authenticated old Agent acknowledgement and independent HTTPS/GOST processes";
    await retry(async () => {
      assert.ok(!(await rpc("legacyForwarding.status")).rules.some(row => row.ruleKey === oldRule.id));
      assert.equal(occupied(), false);
    }, 40, 600);
    await post("legacyForwarding.archiveResource", { protocol, id: Number(oldResource.id) });
    await post("legacyForwarding.archiveResource", { protocol, id: Number(dnsResource.id) });
    const persisted = docker("exec", agent, "sh", "-ec", 'if test -e "$1"; then cat "$1"; fi', "sh", desiredFile);
    if (persisted) assert.equal(JSON.parse(persisted).state, "delete");
    assert.deepEqual(await post("httpsProxy.reveal", { id: created.id }), wanted);
    assert.equal(await curlProxy("https://api.ipify.org"), nodeIP + "\n200");
    await proveRetained();
    record("v23328-old-agent-authenticated-retirement-preserved-gost-and-https");
  }

  if (v2rayNBinary) {
    stage = "copy both share links and import them with v2rayN 7.25.6";
    await browser("share", true);
    const firstLink = readFileSync(sharedLink, "utf8");
    const profile = JSON.parse(Buffer.from(firstLink.split("/").at(-1), "base64url"));
    assert.ok(profile.Username === wanted.username && profile.Password === wanted.password && profile.Remarks === created.name);
    assert.equal(profile.Address, proxyDomain);
    assert.equal(profile.Port, proxyPort);
    assert.equal(profile.ConfigType, 10);
    assert.equal(profile.CoreType, 2);
    const { v2rayNFixture } = await import("./v2rayn-fixture.mjs");
    v2rayN = v2rayNFixture(v2rayNBinary, join(fixture, "ca.pem"), evidence);
    const firstIndex = await v2rayN.importLink(firstLink, profile);
    await v2rayN.screenshot();
    stage = "compare the fields with an actual v2rayN internal clipboard export";
    await v2rayN.exportProfile(profile);
    record("v2rayn-7.25.6-official-export-matches-profile-fields");
    const standardPort = { ...profile, Port: 443 };
    const standardPortLink = "v2rayn://http/" + Buffer.from(JSON.stringify(standardPort)).toString("base64url");
    await v2rayN.importLink(standardPortLink, standardPort);
    stage = "connect through Xray from the imported v2rayN profile";
    await v2rayN.request(firstIndex, profile, nodeIP, true);
    record("v2rayn-7.25.6-clipboard-import-and-real-ipv4-tls", { ports: [443, proxyPort], egress: nodeIP, untrustedCaRejected: true });

    stage = "rotate test credentials and reuse the v2rayN clipboard action";
    // The browser sign-in replaces the fixture administrator's API session.
    await login(admin);
    const rotated = { username: "rotation@proxy", password: "updated:credential#%?@+" };
    await post("httpsProxy.edit", { id: created.id, name: created.name, ...rotated });
    await retry(async () => assert.equal((await list())[0].phase, "running"), 25, 600);
    await browser("share");
    const secondLink = readFileSync(sharedLink, "utf8");
    const changed = { ...profile, Username: rotated.username, Password: rotated.password };
    const secondIndex = await v2rayN.importLink(secondLink, changed);
    await v2rayN.request(secondIndex, changed, nodeIP);
    assert.ok((await curlProxy("http://origin.fixture.example", wanted)).endsWith("\n407"));
    Object.assign(wanted, rotated);
    await proveRetained();
    record("v2rayn-7.25.6-rotated-credentials-and-real-ipv4-tls", { egress: nodeIP });
  }

  if (phase02) {
    stage = "Cloudflare DNS ownership and asynchronous deployment";
    await login(unrelated);
    assert.equal((await rpc("httpsProxy.publicDomains")).canUse, false);
    const settingsId = 1;
    await post("httpsProxy.create", { name: "blocked", hostId: host.id, platformDomainId: settingsId, prefix: "unauthorised", port: 18444 }, 403);
    await login(admin);
    const [domain] = (await rpc("httpsProxy.publicDomains")).domains;
    assert.equal(domain.domain, phase02Domain);
    const createPlatform = (name, port) => post("httpsProxy.create", { name, hostId: host.id, platformDomainId: domain.id, prefix: name, port });
    const blocked = await createPlatform("taken", 18444);
    await retry(async () => assert.equal((await list()).find(row => row.id === blocked.id)?.dnsError, "cloudflare_conflict"), 14, 350);
    await post("httpsProxy.create", { name: "duplicate", hostId: host.id, platformDomainId: domain.id, prefix: "taken", port: 18446 }, 409);
    const publicNode = await createPlatform("new", 18445);
    await retry(async () => assert.equal((await list()).find(row => row.id === publicNode.id)?.dnsState, "ready"), 30, 550);
    await browser("phase02");
    await login(admin);
    await lifecycle(blocked.id, "delete");
    await post("httpsProxy.retryPublicDomain", { id: blocked.id });
    await lifecycle(publicNode.id, "delete");
    await retry(async () => {
      const row = (await list()).find(row => row.id === publicNode.id);
      if (!row) return;
      if (row.dnsCleanup) await post("httpsProxy.retryPublicDomain", { id: publicNode.id });
      assert.ok(!(await list()).some(item => item.id === publicNode.id));
    }, 24, 600);
    const cloud = path => insideCurl(["-q", "-4fsS", "--noproxy", "*", "--max-time", "5", "--cacert", "/fixture/ca.pem",
      "--resolve", "api.cloudflare.com:443:" + dnsIP, "-H", "Authorization: Bearer " + phase02Token, "https://api.cloudflare.com" + path])
      .then(result => JSON.parse(result.stdout).result);
    assert.deepEqual((await cloud("/client/v4/zones/" + phase02ZoneId + "/dns_records")).map(record => record.name), ["taken.cc.fixture.example"]);
    record("phase02-dns-only-a-conflict-permissions-and-owned-cleanup", { cloudflare: "isolated-api" });
    const totals = await retry(async () => {
      const row = (await list()).find(row => row.id === created.id);
      assert.ok(row.traffic.lifetime > 0, "waiting for persisted per-resource traffic");
      return row.traffic.lifetime;
    }, 80, 750);
    const mail = await retry(async () => {
      const delivered = await cloud("/fixture/mail-count");
      assert.deepEqual(delivered, { messages: 3, renewal: 1, traffic: 1, tests: 1 });
      return delivered;
    }, 15, 800);
    phase02Lifetime = totals;
    record("phase02-smtp-and-traffic-verified", { smtp: "isolated-implicit-tls", mail, observedLifetimeBytes: totals });
    if (finalAcceptance) {
      record("final-small-container-active", { panel: sampleContainer(panel), agent: sampleContainer(agent) });
      stage = "verify SQLite, certificate, credentials and unaffected TCP after panel restart";
      docker("stop", panel);
      await proveRetained();
      assert.equal(await curlProxy("https://api.ipify.org"), nodeIP + "\n200");
      docker("start", panel);
      await retry(() => rpc("setup.status"), 25, 500);
      await login(admin);
      const restored = await retry(async () => {
        const row = (await list()).find(item => item.id === created.id);
        assert.equal(row?.phase, "running");
        assert.ok(row.traffic.lifetime >= phase02Lifetime);
        assert.equal(row.domain, proxyDomain);
        return row;
      }, 18, 700);
      assert.deepEqual(await post("httpsProxy.reveal", { id: created.id }), wanted);
      await proveRetained();
      record("final-panel-restart-retained-sqlite-credentials-traffic-and-tcp", { bytes: restored.traffic.lifetime });
    }
  }

  stage = "ownership, restart and independent cleanup";
  await login(unrelated);
  assert.deepEqual(await list(), []);
  await post("httpsProxy.reveal", { id: created.id }, 404);
  await post("httpsProxy.preflight", config, 403);
  await login(admin);
  if (!v2rayNBinary || previousPanel) {
    await lifecycle(created.id, "restart");
    await retry(async () => assert.equal((await list())[0].phase, "running"), 24, 600);
    await proveRetained();
    retained.destroy();
    retained = undefined;
    stage = "Agent restart, restored active proxy and cleanup";
    docker("restart", agent);
    await retry(async () => assert.equal(await curlProxy("https://api.ipify.org"), nodeIP + "\n200"), 20, 700);
    const restored = await retry(async () => {
      const [row] = await list();
      assert.ok((await rpc("httpsProxy.hosts")).some(item => item.id === host.id && item.ready));
      assert.equal(row.phase, "running");
      return row;
    }, 16, 500);
    if (phase02) {
      assert.ok(restored.traffic.lifetime >= phase02Lifetime);
      assert.ok((await post("httpsProxy.check", { id: created.id })).ip === nodeIP);
      const [checked] = await list();
      assert.equal(checked.tcp.status, "ok");
      assert.equal(checked.tls.status, "ok");
      record("phase02-live-ipv4-tcp-tls-check-and-meter-restart", { beforeBytes: phase02Lifetime, afterBytes: checked.traffic.lifetime });
    }
    record("agent-restart-restored-proxy-and-preserved-registration");
    await lifecycle(created.id, "delete");
    await retry(async () => assert.equal((await list()).length, 0), 20, 600);
    docker("exec", agent, "sh", "-c", 'test ! -e "$1"', "sh", state + "/" + created.id);
    assert.deepEqual(await list(), []);
    record("isolated-lifecycle-recovers-and-only-removes-proxy-files");
  }
  if (finalAcceptance) record("final-https-proxy-stabilization-pass");
  record(phase02 ? "https-proxy-phase02-pass" : v2rayNBinary ? "https-proxy-v2rayn-pass" : "https-proxy-phase01-pass");
} catch (error) {
  const message = String(error.stderr || error.message).replaceAll(/[a-f0-9]{32,}/g, "[redacted]").trim();
  const detail = message.split("\n").filter(Boolean).slice(0, 4).join(" ").slice(0, 530);
  console.error("::error title=HTTPS proxy fixture::" + (stage + " — " + detail).replaceAll("%", "%25"));
  record("https-proxy-phase01-failed", { stage, detail });
  for (const node of nodes) {
    try {
      const status = docker("inspect", "--format", "{{.State.Status}}/{{.State.ExitCode}}", node);
      const name = node.split("-").at(-1);
      const logs = (await run("docker", ["logs", "--tail", "24", node], { timeout: 5000 }));
      const issue = (logs.stdout + logs.stderr).split("\n").filter(line =>
        /error|failed|temporar|registration|presence|register|listening|state unavailable/i.test(line)).slice(-4).join(" | ");
      console.error("::notice title=Isolated proxy container::" +
        [name, status, issue.replaceAll(/[a-f0-9]{32,}/g, "[redacted]").slice(0, 670)].filter(Boolean).join(" ").replaceAll("%", "%25"));
    } catch {}
  }
  process.exitCode = 1;
} finally {
  await v2rayN?.stop();
  retained?.destroy();
  for (const node of nodes.reverse()) { try { docker("rm", "-fv", node); } catch {} }
  try { docker("network", "rm", network); } catch {}
  if (previousPanel) { try { docker("volume", "rm", panelVolume); } catch {} }
  rmSync(fixture, { recursive: true, force: true });
}
