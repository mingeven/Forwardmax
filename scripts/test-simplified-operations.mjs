import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { retry } from "./phase031-workload.mjs";

const [image, source, evidence] = process.argv.slice(2);
assert.ok(image && /^[a-f0-9]{40}$/.test(source) && evidence);
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 95_000 }).trim();
const fixture = mkdtempSync(join(tmpdir(), "fmx-native-"));
const prefix = "fmx-native-" + randomBytes(4).toString("hex");
const nodes = [];
const network = prefix + "-network";
const nodeImage = prefix + "-agent";
// TEST-NET-3 never reaches the public Internet. Unlike RFC 2544, it can
// be reported by the unmodified Agent as its own IPv4 address.
const subnet = "203.0.113.";
const origin = "https://panel.fixture.invalid:4443";
const secret = randomBytes(32).toString("hex");
const admin = { username: "operations@fixture.invalid", password: randomBytes(24).toString("hex") };
const version = JSON.parse(readFileSync("package.json")).version;
let cookie = "";
let stage = "IPv4 network setup";
let held, traffic;
let watchedTunnel;
const record = (check, details = {}) => {
  appendFileSync(evidence, JSON.stringify({ source, check, ...details }) + "\n");
  console.log(check);
};
function container(name, ip, flags, containerImage, command = []) {
  const fullName = prefix + "-" + name;
  nodes.push(fullName);
  docker("run", "-d", "--name", fullName, "--hostname", name, "--network", network, "--ip", subnet + ip,
    ...flags, containerImage, ...command);
  return fullName;
}
async function rpc(route, input, mutation = false) {
  const response = await fetch(`http://${subnet}10:3000/api/trpc/${route}` +
    (!mutation && input ? "?input=" + encodeURIComponent(JSON.stringify({ json: input })) : ""), {
    method: mutation ? "POST" : "GET",
    headers: { "content-type": "application/json", connection: "close", ...(cookie && { cookie }) },
    ...(mutation && { body: JSON.stringify({ json: input }) }),
    signal: AbortSignal.timeout(8000),
  }).catch(error => { throw new Error(route + ": " + error.message + " (" + (error.cause?.code ?? error.cause?.message ?? error.name) + ")"); });
  const data = await response.json();
  assert.ok(response.ok, route + " HTTP " + response.status + " " + (data.error?.json?.message ?? ""));
  cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? cookie;
  return data.result.data.json;
}
const post = (route, input) => rpc(route, input, true);
const readGroup = async id => (await rpc("forwardGroups.list")).find(group => group.id === id);
function publicStatus(path) {
  return Number(execFileSync("curl", ["-q", "-4sS", "--cacert", join(fixture, "cert.pem"),
    "--resolve", "panel.fixture.invalid:4443:" + subnet + "11", "--max-time", "5",
    "--output", "/dev/null", "--write-out", "%{http_code}", origin + path], { encoding: "utf8" }));
}
async function install(name, ip, key, groupId = 0, configureFixturePorts = true) {
  stage = "install " + name + " over IPv4 HTTPS";
  const instance = container(name, ip, ["--entrypoint", "/bin/sleep"], nodeImage, ["infinity"]);
  docker("cp", join(fixture, "cert.pem"), instance + ":/usr/local/share/ca-certificates/panel-fixture.crt");
  docker("exec", instance, "update-ca-certificates");
  await new Promise((resolve, reject) => {
    const child = execFile("docker", ["exec", "-i", "-e", "PANEL_URL=" + origin, "-e", "FORWARDX_AGENT_RELEASE_VERSION=" + version,
      "-e", "FORWARDMAX_EXIT_GROUP_ID=" + groupId, "-e", "FORWARDMAX_NATIVE_EXIT_GROUP=" + Number(groupId > 0),
      instance, "bash", "-euc", 'IFS= read -r key; curl -q -4fsS --proto "=https" "$PANEL_URL/api/agent/discovery.sh" -o /tmp/discovery.sh; bash /tmp/discovery.sh "$key"'],
    { encoding: "utf8", timeout: 45_000 }, (error, stdout, stderr) => {
      if (!error) return resolve();
      const output = (stdout + "\n" + stderr).replaceAll(/[a-f0-9]{64}/g, "[redacted]").trim();
      console.error(output);
      reject(new Error(output.split("\n").slice(-6).join(" / ") || error.message));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(key + "\n");
  });
  docker("exec", instance, "/etc/init.d/forwardx-agent", "status");
  const address = subnet + ip;
  const host = await retry(async () => {
    const online = (await rpc("hosts.list")).find(row => row.name === name && row.isOnline);
    assert.ok(online && online.ipv4 === address, name + " must be online and report its fixture IPv4");
    return online;
  }, 40, 700);
  if (configureFixturePorts) {
    await post("hosts.update", { id: host.id, entryIp: address, tunnelEntryIp: address,
      ...(groupId && { portRangeStart: 17800, portRangeEnd: 17999 }) });
  }
  return { name, instance, id: host.id, address };
}
function dial(port) {
  const socket = connect({ host: subnet + "21", port, family: 4 });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(new Error("IPv4 TCP connected probe timed out")), 12_000);
    socket.once("connect", () => socket.write("peer?\n"));
    socket.once("error", error => { clearTimeout(timer); reject(error); });
    socket.once("close", () => { clearTimeout(timer); reject(new Error("IPv4 TCP closed before reply")); });
    let reply = "";
    function receive(payload) {
      reply += payload.toString();
      const line = reply.indexOf("\n");
      if (line < 0) return;
      clearTimeout(timer);
      socket.off("data", receive);
      resolve({ socket, peer: reply.slice(0, line).trim() });
    }
    socket.on("data", receive);
  });
}

async function peer(port) {
  const { socket, peer: address } = await dial(port);
  socket.destroy();
  return address;
}
function checkHeld(active) {
  const socket = active.socket;
  assert.ok(!socket.destroyed && !socket.readableEnded, "retained TCP closed before the health check");
  const marker = Buffer.from("sentinel");
  return new Promise((resolve, reject) => {
    let tail = Buffer.alloc(0);
    function finish(error) {
      clearTimeout(timer);
      socket.off("data", received);
      socket.off("close", closed);
      socket.off("error", finish);
      if (error) reject(error); else resolve();
    }
    function closed() { finish(new Error("retained TCP closed before the response")); }
    function received(chunk) {
      const combined = Buffer.concat([tail, chunk]);
      if (combined.includes(marker)) return finish();
      tail = combined.subarray(-marker.length);
    }
    const timer = setTimeout(() => finish(new Error("retained TCP response timed out")), 3000);
    socket.on("data", received);
    socket.once("close", closed);
    socket.once("error", finish);
    socket.write(marker);
  });
}

function runtimeEntries(tunnelId) {
  return JSON.parse(docker("exec", prefix + "-entry", "node", "-e",
    'const fs = require("node:fs"); const path = "/run/forwardx-agent/fxp-entry-group-v1-" + process.argv[1] + ".json"; const cfg = JSON.parse(fs.readFileSync(path)); console.log(JSON.stringify((cfg.entries || []).map(r => ({ rule: r.ruleId, port: r.listenPort, exits: (r.exits || []).map(x => [x.host, x.port]) }))));',
    String(tunnelId)));
}

async function waitForNativePath(tunnelId, port, exits) {
  return retry(() => {
    const route = runtimeEntries(tunnelId).find(row => row.port === port);
    assert.ok(route, "entry is waiting for rule " + port);
    for (const exit of exits) {
      const endpoint = route.exits.find(([address]) => address === exit.address);
      assert.ok(endpoint, "entry has no configured endpoint for " + exit.name);
      assert.ok(docker("exec", exit.instance, "ss", "-H", "-lnt", "sport = :" + endpoint[1]),
        exit.name + " is waiting for its FXP listener on " + endpoint[1]);
    }
  }, 35, 800);
}

async function samplePeers(port, expected) {
  const seen = new Set();
  let lastError = "";
  return retry(async () => {
    try { seen.add(await peer(port)); }
    catch (error) { lastError = error.message; }
    assert.deepEqual([...seen].sort(), [...expected].sort(),
      `TCP port ${port} reached ${[...seen].join(", ") || "no peers"}; expected ${expected.join(", ")}; recent connection error: ${lastError || "none"}`);
    return [...seen];
  }, 28, 300);
}

try {
  docker("network", "create", "--internal", "--subnet", subnet + "0/24", network);
  assert.equal(docker("network", "inspect", "--format", "{{.Internal}}/{{.EnableIPv6}}", network), "true/false");
  const panel = container("panel", 10, ["--network-alias", "panel", "-e", "DATABASE_TYPE=sqlite",
    "-e", "FORWARDX_TRUST_PROXY=1"], image);
  assert.equal(docker("inspect", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', panel), source);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=panel.fixture.invalid", "-addext", "subjectAltName=DNS:panel.fixture.invalid",
    "-keyout", join(fixture, "key.pem"), "-out", join(fixture, "cert.pem")], { stdio: "ignore" });
  writeFileSync(join(fixture, "Caddyfile"), readFileSync("deploy/lab-panel.shared.Caddyfile", "utf8") + `
https://panel.fixture.invalid:4443 {
  tls /fixture/cert.pem /fixture/key.pem
  reverse_proxy 127.0.0.1:8080 {
    header_up X-Forwarded-For {http.request.remote.host}
    header_up X-Forwardmax-Proxy-Token {$LAB_PROXY_TOKEN}
  }
}
`);
  const proxyImage = readFileSync("deploy/lab-panel.shared.compose.yml", "utf8").match(/image: (docker.io\/library\/caddy@sha256:[a-f0-9]{64})/)[1];
  container("proxy", 11, ["--network-alias", "panel.fixture.invalid",
    "--mount", "type=bind,src=" + fixture + ",dst=/fixture,readonly",
    "-e", "LAB_DOMAIN=panel.fixture.invalid", "-e", "LAB_ALLOWED_IPV4=192.0.2.66",
    "-e", "LAB_PROXY_TOKEN=" + secret], proxyImage, ["caddy", "run", "--config", "/fixture/Caddyfile", "--adapter", "caddyfile"]);
  await retry(() => assert.equal(publicStatus("/api/agent/discovery.sh"), 403), 25, 500);
  await retry(() => rpc("setup.status"), 25, 500);
  await post("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
  await post("setup.createAdmin", { email: admin.username, password: admin.password, name: "原生出口验收" });
  await post("auth.login", admin);
  assert.equal(publicStatus("/api/agent/discovery.sh"), 200);
  assert.equal(publicStatus("/"), 403);
  assert.equal(publicStatus("/api/trpc/auth.me"), 403);
  record("ingress-403-before-setup-200-after-with-admin-gate");

  stage = "build isolated Linux installation fixture";
  execFileSync("docker", ["build", "-q", "-t", nodeImage, "--build-arg", "PANEL_IMAGE=" + image, "-"], {
    input: 'ARG PANEL_IMAGE\nFROM ${PANEL_IMAGE}\nRUN apt-get -o Acquire::ForceIPv4=true update --error-on=any && apt-get install -y --no-install-recommends jq iproute2 procps && rm -rf /var/lib/apt/lists/*\n',
    timeout: 120_000, stdio: ["pipe", "ignore", "inherit"],
  });
  stage = "configure ordinary and native enrollment";
  const ordinary = await post("agentTokens.configureDiscovery", {});
  const { id: groupId } = await post("forwardGroups.create", { name: "原生出口轮询验收", groupType: "host", groupMode: "exit", members: [] });
  const group = await post("agentTokens.configureDiscovery", { exitGroupId: groupId, nativeExitGroup: true });
  const entry = await install("entry", 21, ordinary.key);
  // An internal bridge deliberately has no default route for the Agent to
  // use as a NIC hint. Select the real interface carrying the fixture IPv4.
  const interfaces = JSON.parse(docker("exec", entry.instance, "ip", "-4", "-j", "addr"));
  const businessNIC = interfaces.find(link => link.addr_info.some(address => address.local === entry.address))?.ifname;
  assert.ok(businessNIC, "the fixture entry must own a concrete IPv4 interface");
  await post("monitoring.capacity", { hostId: entry.id, config: { interface: businessNIC } });
  const first = await install("exit-a", 22, group.key, groupId);
  const second = await install("exit-b", 23, group.key, groupId);
  assert.notEqual(first.id, second.id);
  const native = await readGroup(groupId);
  assert.equal(native.exitStrategy, "round_robin");
  assert.deepEqual(native.members.map(row => row.hostId), [first.id, second.id]);
  record("isolated-linux-installers-registered", { entry: entry.id, exits: [first.id, second.id], group: groupId });
  assert.equal((await rpc("smartBalancing.exitExecution")).available, false);

  stage = "direct GOST and fixed FXP IPv4 traffic";
  const target = subnet + "30";
  container("target", 30, [], image, ["node", "-e",
    `require('node:net').createServer(s => { let handshake = true; s.on('data', d => { if (handshake) { handshake = false; s.write(s.remoteAddress + '\\n'); } else s.write(d); }); }).listen(31000,'${target}')`]);
  const rule = (name, sourcePort, tunnelId) => post("rules.create", { name, hostId: entry.id, forwardType: "gost",
    sourcePort, targetIp: target, targetPort: 31000, protocol: "tcp", ...(tunnelId && { tunnelId }) });
  const tunnel = (name, exitHostId, port, exitGroup) => post("tunnels.create", {
    name, entryHostId: entry.id, exitHostId, mode: "forwardx", forwardxVersion: "v1", listenPort: port,
    // Match the panel's tunnel form, which expands the selected group's members.
    ...(exitGroup ? {
      networkType: "public", exitGroupId: exitGroup.id, loadBalanceEnabled: exitGroup.members.length > 1,
      loadBalanceStrategy: exitGroup.exitStrategy,
      loadBalanceExits: exitGroup.members.slice(1).map(({ hostId, connectHost }) => ({ hostId, connectHost })),
    } : { networkType: "private", connectHost: first.address }),
  });
  await rule("测试主播 · 单机直转", 20100);
  assert.equal(await retry(() => peer(20100), 30, 500), entry.address);
  const fixed = await tunnel("单出口固定隧道", first.id, 17800);
  await rule("测试主播 · 双机隧道", 20101, fixed.id);
  assert.equal(await retry(() => peer(20101), 30, 500), first.address);
  record("ipv4-direct-gost-and-single-exit-fxp", { direct: entry.address, fixed: first.address });

  stage = "native round robin";
  const multi = await tunnel("原生出口组隧道", first.id, 17801, native);
  watchedTunnel = multi.id;
  const monitoredRule = await rule("测试主播 · 原生多出口", 20102, multi.id);
  await waitForNativePath(multi.id, 20102, [first, second]);
  const initialPeers = await samplePeers(20102, [first.address, second.address]);
  record("native-round-robin", { peers: initialPeers });
  for (let index = 0; index < 4; index++) {
    held = await dial(20102);
    if (held.peer === first.address) break;
    held.socket.destroy();
  }
  assert.equal(held.peer, first.address);
  await checkHeld(held);
  const keepAlivePayload = Buffer.alloc(16_384, 1);
  held.socket.on("data", () => {});
  traffic = setInterval(() => {
    if (!held.socket.destroyed && !held.socket.writableNeedDrain) held.socket.write(keepAlivePayload);
  }, 200);
  const third = await install("exit-c", 24, group.key, groupId, false);
  stage = "third native member and active tunnel protection";
  const enlargedGroup = await readGroup(groupId);
  assert.deepEqual(enlargedGroup.members.map(row => row.hostId), [first.id, second.id, third.id]);
  await checkHeld(held);
  const unchangedPeers = await samplePeers(20102, [first.address, second.address]);
  const enlargedTunnel = await tunnel("扩容后使用三出口的隧道", first.id, 17802, enlargedGroup);
  await rule("验收 · 扩容后新建规则", 20103, enlargedTunnel.id);
  await waitForNativePath(enlargedTunnel.id, 20103, [first, second, third]);
  const expandedPeers = await samplePeers(20103, [first.address, second.address, third.address]);
  await checkHeld(held);
  record("third-member-new-tunnel-and-live-tunnel-protection", { unchangedPeers, expandedPeers, retained: held.peer });

  stage = "native failover with an unaffected TCP connection";
  docker("stop", "--time", "0", second.instance);
  const healthyExisting = await samplePeers(20102, [first.address]);
  const healthyPeers = await samplePeers(20103, [first.address, third.address]);
  await checkHeld(held);
  record("native-exit-failure-with-unaffected-tcp", { healthyExisting, healthyPeers, retained: held.peer });
  stage = "native monitoring and browser capture";
  clearInterval(traffic);
  const burst = Buffer.alloc(120_000, 1);
  traffic = setInterval(() => {
    if (!held.socket.destroyed && !held.socket.writableNeedDrain) held.socket.write(burst);
  }, 150);
  const sample = await retry(async () => {
    const monitored = await rpc("monitoring.snapshot", { view: "rules", ruleId: monitoredRule.id });
    const rule = monitored.rules.find(row => row.id === monitoredRule.id);
    assert.ok(rule && rule.rx > 0 && rule.tx > 0 && !rule.business, "rule Mbps from actual TCP without a second business object");
    const [host] = await rpc("hosts.latestMetricsSummary", { hostIds: [entry.id] });
    assert.equal(host.bandwidth.source, "interface");
    assert.equal(host.bandwidth.interface, businessNIC);
    assert.ok(host.bandwidth.rx > 0 && host.bandwidth.tx > 0, "business NIC must report real Mbps");
    return { ruleRx: rule.rx, ruleTx: rule.tx, hostRx: host.bandwidth.rx, hostTx: host.bandwidth.tx };
  }, 24, 800);
  record("measured-host-and-rule-mbps", sample);
  // Capture the actual running panel while the retained TCP connection carries traffic.
  await promisify(execFile)(process.execPath, ["scripts/test-panel-help.mjs", image, dirname(evidence), `http://${subnet}10:3000`],
    { env: { ...process.env, FORWARDMAX_BROWSER_FIXTURE_ADMIN: JSON.stringify(admin) }, timeout: 45_000 });
  record("native-operations-pass");
} catch (error) {
  const detail = String(error.stderr ?? error.message).replaceAll(/[a-f0-9]{64}/g, "[redacted]").trim().split("\n").filter(Boolean).slice(0, 5).join(" ").slice(0, 460);
  console.error("::error title=Native operations fixture::" + (stage + " — " + detail).replaceAll("%", "%25"));
  record("native-operations-failed", { stage, detail });
  if (watchedTunnel && nodes.includes(prefix + "-entry")) {
    try {
      const entries = runtimeEntries(watchedTunnel);
      record("native-runtime-endpoints-on-failure", { entries });
      console.log("::notice title=FXP fixture endpoints::" + JSON.stringify(entries));
    } catch {}
    try {
      const recentFxP = docker("exec", prefix + "-entry", "sh", "-c",
        'grep -Ei "incremental|restart|forced|endpoint (setup|unhealthy)|session error|[Ff][Xx][Pp].*(listen|apply|drain|failed)" /var/log/forwardx-agent/agent-go.log | tail -6')
        .replaceAll(/[a-f0-9]{64}/g, "[redacted]").split("\n");
      record("entry-reconciliation-on-failure", { rows: recentFxP });
      for (const row of recentFxP) console.log("::notice title=Entry runtime::" + row.slice(0, 330).replaceAll("%", "%25"));
    } catch {}
  }
  process.exitCode = 1;
} finally {
  clearInterval(traffic);
  held?.socket.destroy();
  for (const node of nodes.reverse()) { try { docker("rm", "-fv", node); } catch {} }
  try { docker("network", "rm", network); } catch {}
  try { execFileSync("docker", ["image", "rm", nodeImage], { stdio: "ignore" }); } catch {}
  rmSync(fixture, { recursive: true, force: true });
}
