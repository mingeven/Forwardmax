import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { retry } from "./phase031-workload.mjs";

const candidate = process.argv[2] ?? "forwardmax:ci";
const baseline = "ghcr.io/mingeven/forwardmax@sha256:55b84a82ebd6e31f47497e0cbc8b6cdb197e7ec7a3bcf5993feaf7e8ae15cdbd";
const fixture = "phase06-" + randomBytes(6).toString("hex");
const volume = fixture + "-data";
const copy = fixture + "-backup";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fmx-chrome-"));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 90_000 }).trim();
const containers = new Set();
let browser, ws;
let stage = "previous-release";
const email = "phase06@fixture.invalid";
const password = randomBytes(18).toString("hex");
const persistedRule = "Phase 06 existing rule";

function start(image, data, label) {
  const name = fixture + "-" + label;
  docker("run", "-d", "--name", name, "-p", "127.0.0.1::3000",
    "-e", "DATABASE_TYPE=sqlite", "-v", data + ":/data", image);
  containers.add(name);
  return { name, origin: "http://" + docker("port", name, "3000/tcp") };
}

function remove(instance) {
  docker("rm", "-fv", instance.name);
  containers.delete(instance.name);
}

async function rpc(instance, route, input, method = input === undefined ? "GET" : "POST") {
  const headers = { "content-type": "application/json" };
  if (instance.cookie) headers.cookie = instance.cookie;
  const query = method === "GET" && input !== undefined ? "?input=" + encodeURIComponent(JSON.stringify({ json: input })) : "";
  const response = await fetch(instance.origin + "/api/trpc/" + route + query, {
    method, headers, signal: AbortSignal.timeout(5000),
    body: method === "POST" ? JSON.stringify({ json: input }) : undefined,
  });
  assert.ok(response.ok, route + " HTTP " + response.status);
  const cookie = response.headers.get("set-cookie");
  if (cookie) instance.cookie = cookie.split(";", 1)[0];
  return (await response.json()).result.data.json;
}

async function verifyState(instance) {
  await retry(async () => assert.equal((await rpc(instance, "setup.status")).hasAdmin, true), 45);
  await rpc(instance, "auth.login", { username: email, password });
  const { hosts } = await rpc(instance, "monitoring.snapshot", { view: "hosts" }, "GET");
  assert.equal(hosts.filter(host => host.name === "phase06-old-node").length, 1);
  const { rules } = await rpc(instance, "monitoring.snapshot", { view: "rules" }, "GET");
  assert.equal(rules.filter(rule => rule.name === persistedRule).length, 1);
}

async function browserReview(instance) {
  browser = spawn(process.env.CHROME_BIN || "google-chrome", [
    "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
    "--no-first-run", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    "--no-proxy-server", "--lang=zh-CN",
    "--user-data-dir=" + profile, "about:blank",
  ], { stdio: "ignore" });
  browser.on("error", () => {});
  const port = await retry(() => fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0], 12);
  const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  ws = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const response = JSON.parse(data);
    const callback = pending.get(response.id);
    if (callback) callback(response);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(method + " timed out")); }, 7000);
    pending.set(requestId, response => {
      clearTimeout(timer);
      pending.delete(requestId);
      if (response.error) reject(new Error(method + " protocol failed"));
      else resolve(response.result);
    });
    ws.send(JSON.stringify({ id: requestId, method, params }));
  });
  async function navigate(url) {
    const navigation = await send("Page.navigate", { url });
    assert.ok(!navigation.errorText, navigation.errorText);
  }
  stage = "browser navigation";
  await send("Page.enable");
  await navigate(instance.origin + "/login");
  await retry(async () => {
    const result = await send("Runtime.evaluate", { expression: "location.origin", returnByValue: true });
    assert.equal(result.result.value, instance.origin);
  }, 12);
  stage = "browser sign-in";
  const credentials = JSON.stringify({ json: { username: email, password } });
  const loggedIn = await send("Runtime.evaluate", {
    expression: `(async () => {
      const login = await fetch('/api/trpc/auth.login', {method:'POST', headers:{'content-type':'application/json'}, body:${JSON.stringify(credentials)}});
      const session = await fetch('/api/trpc/auth.me');
      return {ok:login.ok, role:(await session.json())?.result?.data?.json?.role};
    })()`, awaitPromise: true, returnByValue: true,
  });
  assert.equal(loggedIn.exceptionDetails?.exception?.description, undefined, "Browser login request failed");
  assert.deepEqual(loggedIn.result.value, { ok: true, role: "admin" });
  for (const [route, expected] of [
    ["/monitoring/hosts", /主机监控|Host monitoring/i],
    ["/monitoring/rules", /转发监控|Rule monitoring|Forwarding monitoring/i],
    ["/monitoring/links", /链路监控|Link monitoring/i],
    ["/monitoring/events", /异常事件|Events/i],
    ["/smart-balancing/groups", /设备组|Groups/i],
    ["/smart-balancing/policy", /调度策略|Balancing policy/i],
    ["/smart-balancing/incidents", /容灾已关闭|resilience.*(?:off|disabled)/i],
  ]) {
    stage = "browser " + route;
    await navigate(instance.origin + route);
    await retry(async () => {
      const response = await send("Runtime.evaluate", {
        expression: "({path:location.pathname, text:document.body?.innerText || '', alerts:[...document.querySelectorAll('[role=alert]')].map(x=>x.innerText).filter(Boolean), mode:document.querySelector('main select')?.value, modes:[...(document.querySelector('main select')?.options || [])].map(x=>x.value)})",
        returnByValue: true,
      });
      const visible = response.result.value;
      assert.equal(visible.path, route);
      assert.match(visible.text, expected);
      assert.deepEqual(visible.alerts, []);
      if (route.startsWith("/monitoring/")) assert.match(visible.text, /面板读取时间|Snapshot read at/i);
      if (route === "/monitoring/hosts") assert.match(visible.text, /phase06-old-node/);
      if (route === "/smart-balancing/policy") {
        assert.equal(visible.mode, "off");
        assert.deepEqual(visible.modes, ["off", "shadow"]);
      }
    }, 25);
    console.log("Browser fixture route passed " + route);
  }
}

try {
  docker("pull", baseline);
  assert.equal(docker("image", "inspect", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', baseline),
    "c4a78c60384050da01b4bd52a8eaecf5077086f4");
  docker("volume", "create", volume);
  docker("volume", "create", copy);
  const old = start(baseline, volume, "previous");
  await retry(() => rpc(old, "setup.status"), 45);
  await rpc(old, "setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
  await rpc(old, "setup.createAdmin", { email, password, name: "Release delivery fixture" });
  await rpc(old, "auth.login", { username: email, password });
  const discovery = await rpc(old, "agentTokens.configureDiscovery", { enabled: true });
  const registration = await fetch(old.origin + "/api/agent/discover", {
    method: "POST", headers: { authorization: "Bearer " + discovery.key, "content-type": "application/json" },
    body: JSON.stringify({ registrationId: randomBytes(32).toString("hex"), hostname: "phase06-old-node" }),
  });
  assert.ok(registration.ok, "legacy node enrollment required");
  const { token } = await registration.json();
  execFileSync("docker", ["exec", "-i", old.name, "node", "-e",
    'const fs = require("node:fs"); fs.writeFileSync("/data/qualification-agent.json", fs.readFileSync(0), { mode: 0o600 })'],
  { input: JSON.stringify({ panelUrl: "http://127.0.0.1:3000", token }), timeout: 5000 });
  const oldAgent = "/data/qualification-old-agent";
  docker("exec", old.name, "cp", "/app/dist/agent/forwardx-agent-linux-amd64", oldAgent);
  docker("exec", old.name, oldAgent, "-config", "/data/qualification-agent.json", "-register");
  const { hosts } = await rpc(old, "monitoring.snapshot", { view: "hosts" }, "GET");
  const node = hosts.find(host => host.name === "phase06-old-node");
  assert.ok(node, "previous database contains the installed node");
  await rpc(old, "rules.create", { hostId: node.id, name: persistedRule, forwardType: "gost", protocol: "tcp",
    sourcePort: 49190, targetIp: "127.0.0.1", targetPort: 49191 });
  const identity = docker("exec", old.name, "sha256sum", "/data/installation.json");
  remove(old);
  stage = "upgrade";
  docker("run", "--rm", "--network", "none", "-v", volume + ":/data:ro", "-v", copy + ":/backup",
    "--entrypoint", "sh", candidate, "-ec", "cp -a /data/. /backup/");
  const updated = start(candidate, volume, "candidate");
  await verifyState(updated);
  docker("exec", updated.name, oldAgent, "-config", "/data/qualification-agent.json", "-register");
  assert.equal(docker("exec", updated.name, "sha256sum", "/data/installation.json"), identity);
  stage = "browser startup";
  await browserReview(updated);
  remove(updated);
  stage = "rollback";
  const restored = start(baseline, copy, "restored");
  await verifyState(restored);
  docker("exec", restored.name, oldAgent, "-config", "/data/qualification-agent.json", "-register");
  assert.equal(docker("exec", restored.name, "sha256sum", "/data/installation.json"), identity);
  console.log("SQLite previous image, candidate and restored backup accepted the same administrator and legacy Agent identity.");
} catch (error) {
  const detail = error.message.split("\n")[0].replaceAll("%", "%25").slice(0, 300);
  console.log(`::error title=Phase 06 panel audit::${stage} (${detail})`);
  throw error;
} finally {
  ws?.close();
  if (browser) {
    browser.kill();
    await delay(400);
  }
  fs.rmSync(profile, { recursive: true, force: true });
  for (const name of containers) docker("rm", "-fv", name);
  for (const name of [volume, copy]) {
    try { docker("volume", "rm", name); } catch { /* Volume allocation may not have completed. */ }
  }
}
