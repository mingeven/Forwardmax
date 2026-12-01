import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { retry } from "./phase031-workload.mjs";

const [image, evidence, nativeOrigin] = process.argv.slice(2);
assert.ok(image && evidence, "supply the reviewed image and screenshot directory");
const profile = mkdtempSync(join(tmpdir(), "fmx-help-chrome-"));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
const id = "fmx-help-" + randomBytes(6).toString("hex");
const admin = nativeOrigin ? JSON.parse(process.env.FORWARDMAX_BROWSER_FIXTURE_ADMIN)
  : { username: "help-admin@fixture.invalid", password: randomBytes(21).toString("hex") };
const reader = { username: "help-reader@fixture.invalid", password: randomBytes(21).toString("hex") };
let browser, ws, origin, cookie;
let started = false;
let stage = "initialize disposable SQLite fixture";
async function rpc(route, input) {
  const response = await fetch(origin + "/api/trpc/" + route, {
    method: input === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    body: input === undefined ? undefined : JSON.stringify({ json: input }),
    signal: AbortSignal.timeout(4000),
  });
  assert.ok(response.ok, route + " HTTP " + response.status);
  cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? cookie;
  return (await response.json()).result.data.json;
}

try {
  if (nativeOrigin) {
    origin = nativeOrigin;
  } else {
    docker("run", "-d", "--name", id, "-p", "127.0.0.1::3000", "-e", "DATABASE_TYPE=sqlite", image);
    started = true;
    origin = "http://" + docker("port", id, "3000/tcp");
    await retry(() => rpc("setup.status"), 35);
    await rpc("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
    await rpc("setup.createAdmin", { email: admin.username, password: admin.password, name: "帮助验收" });
    await rpc("auth.login", admin);
    await rpc("users.create", { ...reader, name: "文档读者" });
  }

  stage = "start Chromium";
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  let startupError = "";
  browser = spawn(process.env.CHROME_BIN || "google-chrome", [
    "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking", "--disable-gpu",
    "--no-first-run", "--no-proxy-server", "--lang=zh-CN", "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  browser.stderr.on("data", data => { startupError = (startupError + data).slice(-1500); });
  browser.once("error", error => { startupError = error.message; });
  let targets;
  try {
    targets = await retry(async () => {
      const response = await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(1000) });
      assert.ok(response.ok);
      return response.json();
    }, 20, 200);
  } catch (error) {
    const detail = startupError.trim().split("\n").find(line => /error|failed|ENOENT/i.test(line));
    throw new Error(detail || error.message);
  }
  ws = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let next = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const response = JSON.parse(data);
    pending.get(response.id)?.(response);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++next;
    const timer = setTimeout(() => { pending.delete(request); reject(new Error(method + " timed out")); }, 9000);
    pending.set(request, message => {
      clearTimeout(timer);
      pending.delete(request);
      if (message.error) reject(new Error(method + " " + message.error.message));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({ id: request, method, params }));
  });
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description?.split("\n")[0] || "browser evaluation failed");
    return result.result.value;
  }
  async function eventually(expression) {
    await retry(async () => assert.equal(await evaluate(expression), true, expression), 18, 200);
  }
  async function visit(route) {
    const response = await send("Page.navigate", { url: origin + route });
    assert.ok(!response.errorText, response.errorText);
  }
  async function signIn(credentials) {
    const body = JSON.stringify({ json: credentials });
    return evaluate(`(async () => {
      const login = await fetch('/api/trpc/auth.login', {method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(body)}});
      if (!login.ok) return null;
      const me = await fetch('/api/trpc/auth.me');
      return (await me.json())?.result?.data?.json?.role;
    })()`);
  }
  async function screenshot(name) {
    await evaluate("window.scrollTo(0,0); document.fonts.ready.then(() => true)");
    await wait(400);
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    writeFileSync(join(evidence, name), Buffer.from(data, "base64"));
  }

  await send("Page.enable");
  await send("Network.enable");
  // Page rendering and interactions must work while external HTTPS is blocked.
  await send("Network.setBlockedURLs", { urls: ["https://*"] });
  if (!nativeOrigin) await send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: "if (!localStorage.getItem('forwardx-theme')) localStorage.setItem('forwardx-theme','light');",
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 980, deviceScaleFactor: 1, mobile: false });

  stage = "anonymous help redirects to login";
  await visit("/help");
  await eventually(`location.pathname === "/login" && !document.querySelector("[data-help-center]")`);
  assert.equal(await signIn(admin), "admin");

  if (nativeOrigin) {
    stage = "native exit, host bandwidth and rule monitoring screenshots";
    await visit("/tunnels?tab=exits");
    await eventually(`document.body.innerText.includes("原生出口轮询验收") && Array.from(document.querySelectorAll('button')).some(button => /复制部署命令|Copy deployment command/.test(button.textContent))`);
    await screenshot("native-exit-group.png");
    await visit("/hosts");
    await eventually(`document.body.innerText.includes("entry") && document.body.innerText.includes("Mbps") && Array.from(document.querySelectorAll('button')).some(button => /带宽详情|Bandwidth details/.test(button.textContent) || /带宽详情|Bandwidth details/.test(button.getAttribute("aria-label") ?? ""))`);
    await screenshot("host-live-mbps.png");
    await visit("/monitoring/rules");
    await eventually(`document.body.innerText.includes("测试主播 · 原生多出口") && document.body.innerText.includes("Mbps")`);
    await screenshot("rule-live-monitoring.png");
  } else {
    stage = "desktop sidebar, chapter navigation and offline documentation";
    await visit("/");
    const helpButton = `Array.from(document.querySelectorAll('[data-sidebar="menu-button"]')).find(button => /帮助文档|Help documentation/.test(button.textContent))`;
    await eventually("!!(" + helpButton + ")");
    await evaluate(helpButton + ".click()");
    await eventually(`location.pathname === "/help" && !!document.querySelector("[data-help-center] #getting-started")`);
    await eventually(`document.querySelectorAll('nav[aria-label="章节导航"] a').length === 9 && document.documentElement.classList.contains("light")`);
    await screenshot("help-desktop.png");
    await evaluate(`document.querySelector('nav[aria-label="章节导航"] a[href="#balancing"]').click()`);
    await eventually(`location.hash === "#balancing" && !!document.querySelector("#primary-backup")`);

    stage = "Chinese search, deep link, and command copy";
    await evaluate(`document.querySelector('input[aria-label="搜索帮助"]').focus()`);
    await send("Input.insertText", { text: "不可能存在的术语XYZ" });
    await eventually(`document.querySelector('[aria-label="搜索结果"]')?.innerText.includes("没有找到教程") === true`);
    await evaluate(`document.querySelector('button[aria-label="清除搜索"]').click(); document.querySelector('input[aria-label="搜索帮助"]').focus()`);
    await send("Input.insertText", { text: "Agent 离线" });
    await eventually(`!!document.querySelector('[aria-label="搜索结果"] a[href="#agent-offline"]')`);
    await evaluate(`document.querySelector('[aria-label="搜索结果"] a[href="#agent-offline"]').click()`);
    await eventually(`location.hash === "#agent-offline" && document.activeElement.id === "agent-offline"`);
    await evaluate(`document.querySelector("#agent-offline button").click()`);
    await eventually(`document.querySelector("#agent-offline button").innerText.includes("已复制")`);
    assert.equal(await evaluate("navigator.clipboard.readText()"), await evaluate('document.querySelector("#agent-offline code").textContent'));
    await visit("/help#native-multi-exit");
    await eventually(`location.hash === "#native-multi-exit" && !!document.querySelector("#native-multi-exit")`);

    stage = "dark theme";
    await evaluate(`document.querySelector('button[aria-label="切换主题"],button[aria-label="Toggle Theme" i]').click()`);
    await eventually(`document.documentElement.classList.contains("dark")`);
    await screenshot("help-dark.png");

    stage = "mobile layout and return to top";
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
    await eventually(`!!document.querySelector('select[aria-label="移动端章节"]')?.checkVisibility()`);
    await evaluate(`(() => {
      const select = document.querySelector('select[aria-label="移动端章节"]');
      select.value = 'monitoring';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await eventually(`location.hash === "#monitoring" && !!document.querySelector("#traffic") && document.documentElement.scrollWidth <= innerWidth`);
    await evaluate(`Array.from(document.querySelectorAll("[data-help-center] button")).find(button => button.innerText.includes("返回顶部")).click()`);
    await eventually(`document.activeElement.id === "help-top"`);
    await screenshot("help-mobile.png");

    stage = "authenticated reader and admin-only controls";
    assert.equal(await evaluate("fetch('/api/trpc/auth.logout',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>r.ok)"), true);
    await visit("/login");
    await eventually(`location.pathname === "/login"`);
    assert.equal(await signIn(reader), "user");
    await visit("/help#release-notes");
    await eventually(`!!document.querySelector("#current-release")`);
    const authorization = await evaluate("fetch('/api/trpc/smartBalancing.exitExecution').then(r=>r.status)");
    assert.equal(authorization, 403);
    console.log("PASS: sidebar, anonymous and user access, chapters, search, clipboard, themes, mobile and local help");
  }
} catch (error) {
  console.error("::error title=Help browser test::" + (stage + ": " + String(error.message).split("\n")[0]).replaceAll("%", "%25"));
  process.exitCode = 1;
} finally {
  ws?.close();
  if (browser) { browser.kill(); await wait(600); }
  rmSync(profile, { recursive: true, force: true });
  if (started) docker("rm", "-fv", id);
}
