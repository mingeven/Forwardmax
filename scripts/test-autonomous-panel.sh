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
  const request = { headers, signal: AbortSignal.timeout(5000) };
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
docker exec "$instance" node -e '
  fetch("http://127.0.0.1:3000/api/database-health", { signal: AbortSignal.timeout(4000) })
    .then(r => r.json()).then(health => { if (health.state !== "healthy") process.exit(1); })
    .catch(() => process.exit(1));
'
