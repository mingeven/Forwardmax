#!/usr/bin/env bash
set -euo pipefail
image="${1:?Provide the image under test}"
instance="$(docker run -d --network none -e DATABASE_TYPE=sqlite "$image")"
trap 'docker logs --tail 35 "$instance" >&2 || true; docker rm -fv "$instance" >/dev/null' EXIT

docker exec -i "$instance" node - <<'NODE'
const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const { Readable } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const base = "http://127.0.0.1:3000";
let cookie = "";
async function rpc(route, json) {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const request = { headers, signal: AbortSignal.timeout(route === "system.checkUpdate" ? 30_000 : 5000) };
  if (json) Object.assign(request, { method: "POST", body: JSON.stringify({ json }) });
  const response = await fetch(base + "/api/trpc/" + route, request);
  assert.ok(response.ok, route + " returned HTTP " + response.status);
  const session = response.headers.get("set-cookie");
  if (session) cookie = session.split(";", 1)[0];
  return (await response.json()).result.data.json;
}
(async () => {
  for (let attempt = 0; ; attempt++) {
    try { await rpc("setup.status"); break; }
    catch (error) { if (attempt >= 35) throw error; await delay(1000); }
  }
  await rpc("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
  const email = "autonomy@fixture.invalid";
  const password = randomBytes(18).toString("hex");
  const user = await rpc("setup.createAdmin", { email, password, name: "Autonomy fixture" });
  assert.equal(user.success, true);
  await rpc("auth.login", { username: email, password });
  assert.ok(cookie, "login must set a session cookie");
  const update = await rpc("system.checkUpdate");
  assert.equal(update.hasUpdate, false);
  assert.ok(update.error, "offline update check should return a diagnostic");
  assert.equal((await rpc("setup.status")).hasAdmin, true);
  const discovery = await rpc("agentTokens.configureDiscovery", { enabled: true });
  assert.match(discovery.key, /^[a-f0-9]{64}$/);
  const response = await fetch(base + "/api/agent/discover", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + discovery.key },
    body: JSON.stringify({ registrationId: randomBytes(32).toString("hex"), hostname: "autonomy-fixture" }),
  });
  assert.ok(response.ok, "discovery returned HTTP " + response.status);
  const registration = await response.json();
  assert.match(registration.token, /^[a-f0-9]{64}$/);
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const version = require("/app/package.json").version;
  for (const component of ["agent", "fxp", "runtime"]) {
    const url = base + "/api/agent/assets/v" + version + "/forwardx-" + component + "-linux-" + arch;
    const checksum = await fetch(url + ".sha256");
    assert.ok(checksum.ok, component + " checksum HTTP " + checksum.status);
    const asset = await fetch(url);
    assert.ok(asset.ok, component + " asset HTTP " + asset.status);
    const hash = createHash("sha256");
    for await (const chunk of Readable.fromWeb(asset.body)) hash.update(chunk);
    assert.equal(hash.digest("hex"), (await checksum.text()).trim());
  }
  const installer = await fetch(base + "/api/agent/install.sh");
  assert.ok(installer.ok);
  assert.doesNotMatch(await installer.text(), /github\.com\/poouo\/Forwardx|git\.poouo\.com/i);
  const { token } = registration;
  const fs = require("node:fs");
  fs.writeFileSync("/tmp/forwardmax-autonomy-cookie", cookie, { mode: 0o600 });
  fs.writeFileSync("/tmp/forwardmax-autonomy-agent.json", JSON.stringify({ panelUrl: base, token }), { mode: 0o600 });
  console.log("Network-none panel startup, admin session, discovery and asset checksums verified");
})().catch(error => { console.error(error.message); process.exit(1); });
NODE

case "$(docker image inspect --format '{{.Architecture}}' "$image")" in
  amd64) arch=amd64 ;;
  arm64) arch=arm64 ;;
  *) exit 1 ;;
esac
docker exec "$instance" "/app/dist/agent/forwardx-agent-linux-$arch" -config /tmp/forwardmax-autonomy-agent.json -register
docker exec "$instance" ln -s "/app/dist/agent/forwardx-runtime-linux-$arch" /usr/local/bin/forwardx-runtime
docker exec -d "$instance" "/app/dist/agent/forwardx-agent-linux-$arch" -config /tmp/forwardmax-autonomy-agent.json
docker exec -i "$instance" node - <<'NODE'
const assert = require("node:assert/strict");
const net = require("node:net");
const udp = require("node:dgram");
const delay = require("node:timers/promises").setTimeout;
const db = require("better-sqlite3")("/data/forwardx.db", { readonly: true });
const cookie = require("node:fs").readFileSync("/tmp/forwardmax-autonomy-cookie", "utf8");
const base = "http://127.0.0.1:3000";
const testAddress = "127.0.0.1";
const sourcePort = 49190;
const targetPort = 49191;
const message = Buffer.from("forwardmax isolated fixture");

const tcpTarget = net.createServer(socket => socket.pipe(socket));
const udpTarget = udp.createSocket("udp4");
udpTarget.on("message", (data, remote) => udpTarget.send(data, remote.port, remote.address));

function tcpEcho() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: testAddress, port: sourcePort });
    socket.setTimeout(1000, () => socket.destroy(new Error("TCP timeout")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(message));
    socket.on("data", data => { socket.destroy(); resolve(data); });
  });
}
function udpEcho() {
  return new Promise((resolve, reject) => {
    const socket = udp.createSocket("udp4");
    const finish = (error, data) => {
      clearTimeout(timer);
      socket.close();
      if (error) reject(error); else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error("UDP timeout")), 1000);
    socket.once("error", finish);
    socket.once("message", data => finish(null, data));
    socket.send(message, sourcePort, testAddress);
  });
}
async function retry(operation) {
  let error;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { return await operation(); }
    catch (cause) { error = cause; await delay(400); }
  }
  throw error;
}

(async () => {
  await Promise.all([
    new Promise((resolve, reject) => tcpTarget.once("error", reject).listen(targetPort, testAddress, resolve)),
    new Promise((resolve, reject) => udpTarget.once("error", reject).bind(targetPort, testAddress, resolve)),
  ]);
  const host = await retry(() => {
    const result = db.prepare("SELECT id, lastHeartbeat FROM hosts LIMIT 1").get();
    assert.ok(result && result.lastHeartbeat, "Agent heartbeat not persisted");
    return result;
  });
  const rule = await fetch(base + "/api/trpc/rules.create", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ json: {
      hostId: host.id, name: "Autonomy fixture", forwardType: "gost", protocol: "both",
      sourcePort, targetIp: testAddress, targetPort,
    } }),
  });
  const result = await rule.json();
  assert.ok(rule.ok, "rule create failed: " + (result.error?.json?.message || rule.status));
  assert.deepEqual(await retry(tcpEcho), message);
  assert.deepEqual(await retry(udpEcho), message);
  const health = await fetch(base + "/api/database-health", { signal: AbortSignal.timeout(4000) });
  assert.equal((await health.json()).state, "healthy");
  console.log("Network-none Agent heartbeat, rule creation, TCP and UDP verified after update outage");
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => {
  tcpTarget.close();
  udpTarget.close();
  db.close();
});
NODE
