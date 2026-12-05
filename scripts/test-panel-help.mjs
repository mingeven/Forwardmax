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
const finishing = process.env.FORWARDMAX_BROWSER_FINISH;
const reality = process.env.FORWARDMAX_BROWSER_REALITY === "1";
const hysteria = process.env.FORWARDMAX_BROWSER_HYSTERIA === "1";
const multiIngress = process.env.FORWARDMAX_BROWSER_MULTI_INGRESS === "1";
const encryptedUX = process.env.FORWARDMAX_BROWSER_ENCRYPTED_UX === "1";
const httpsProxy = process.env.FORWARDMAX_BROWSER_HTTPS_PROXY;
const shareFile = process.env.FORWARDMAX_V2RAYN_LINK_FILE;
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
    docker("run", "-d", "--name", id, "-p", "127.0.0.1::3000", "-e", "DATABASE_TYPE=sqlite",
      ...(encryptedUX ? ["-e", "FORWARDX_TRUST_PROXY=1"] : []), image);
    started = true;
    origin = "http://" + docker("port", id, "3000/tcp");
    await retry(() => rpc("setup.status"), 35);
    await rpc("setup.saveDatabase", { type: "sqlite", sqlite: { path: "/data/forwardx.db" } });
    await rpc("setup.createAdmin", { email: admin.username, password: admin.password, name: "帮助验收" });
    await rpc("auth.login", admin);
    await rpc("users.create", { ...reader, name: "文档读者" });
    if (hysteria || encryptedUX) {
      // Only saved resource definitions are seeded. No monitored rule,
      // throughput sample, credential or online node is simulated.
      docker("exec", id, "node", "-e", `
        const db = require('better-sqlite3')('/data/forwardx.db');
        const user = db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
        db.prepare('INSERT INTO reality_resources (userId,hostId,name,serverName,coverIP,rateMbps) VALUES (?,?,?,?,?,?)')
          .run(user.id, 1, '隔离测试入口', 'cover.fixture.example', '11.77.55.82', 0);
        db.prepare('INSERT INTO hysteria_resources (resourceKey,userId,hostId,name,serverName,publicIp,rateMbps) VALUES (?,?,?,?,?,?,?)')
          .run('f'.repeat(32), user.id, 1, '隔离测试 QUIC', 'hy.fixture.example','11.77.55.80', 0);
        if (${encryptedUX}) {
          db.prepare('INSERT INTO hosts (id,userId,name,ip,agentVersion,isOnline,lastHeartbeat,agentToken) VALUES (?,?,?,?,?,?,?,?)')
            .run(1, user.id, '隔离验收入口', '11.77.55.80', '2.2.224', 1, Math.floor(Date.now()/1000), "isolated-browser-fixture-host");
          db.prepare('INSERT INTO https_proxy_domains (domain,zoneId,credential,enabled) VALUES (?,?,?,1)')
            .run('hy.fixture.example','a'.repeat(32),'read-only-browser-fixture');
        }
        db.close();
      `);
    }
  }

  stage = "start Chromium";
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  let startupError = "";
  browser = spawn(process.env.CHROME_BIN || "google-chrome", [
    ...(shareFile ? ["--window-size=1440,980"] : ["--headless"]), "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking", "--disable-gpu",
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

  const button = (caption, scope = "document") =>
    `[...${scope}.querySelectorAll('button')].find(item => item.checkVisibility() && !item.disabled && item.textContent.trim() === ${JSON.stringify(caption)})`;
  const dialog = `document.querySelector('[role="dialog"]')`;
  const field = (caption, selector) =>
    `[...${dialog}.querySelectorAll('label')].find(label => label.textContent.trim() === ${JSON.stringify(caption)}).parentElement.querySelector(${JSON.stringify(selector)})`;
  async function click(expression) {
    await eventually(`!!(${expression})?.checkVisibility()`);
    const { x, y } = await evaluate(`(() => { const target = ${expression}; target.scrollIntoView({block:'nearest'}); const r = target.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
  async function choose(caption, value, exact = false) {
    await click(field(caption, 'button[role="combobox"]'));
    const label = JSON.stringify(value);
    const matches = exact ? `item.textContent.trim() === ${label}` : `item.textContent.includes(${label})`;
    await click(`[...document.querySelectorAll('[role="option"]')].find(item => ${matches})`);
    await eventually(`!document.querySelector('[role="listbox"]')`);
  }
  async function fillField(caption, value) {
    const input = field(caption, "input");
    await evaluate(`${input}.focus(); ${input}.select()`);
    await send("Input.insertText", { text: value });
  }

  await send("Page.enable");
  await send("Network.enable");
  if (encryptedUX) await send("Network.setExtraHTTPHeaders", { headers: { "X-Forwarded-Proto": "https" } });
  // Page rendering and interactions must work while external HTTPS is blocked.
  await send("Network.setBlockedURLs", { urls: ["https://*"] });
  if (!nativeOrigin) await send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: "if (!localStorage.getItem('forwardx-theme')) localStorage.setItem('forwardx-theme','light');" +
      (finishing || httpsProxy || reality || hysteria || encryptedUX ? "localStorage.setItem('forwardx.language','zh-CN');" : ""),
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 980, deviceScaleFactor: 1, mobile: false });

  stage = "anonymous help redirects to login";
  await visit("/help");
  await eventually(`location.pathname === "/login" && !document.querySelector("[data-help-center]")`);
  assert.equal(await signIn(admin), "admin");

  if (encryptedUX) {
    const tool = `${dialog}?.querySelector('[aria-labelledby="port-forwarding-tool"]')`;
    async function openResource(kind) {
      await visit("/tunnels?tab=ports");
      await click(button("新增"));
      await eventually(`${tool}?.textContent.trim() === "GOST 普通转发"`);
      if (kind === "GOST") return;
      await click(tool);
      await click(`[...document.querySelectorAll('[role="option"]')].find(item => item.textContent.trim() === ${JSON.stringify(kind)})`);
      await eventually(`!!${dialog}?.querySelector('#encrypted-host')`);
    }
    stage = "light REALITY uses the shared Select and collapses manual controls";
    await openResource("VLESS + REALITY");
    await eventually(`!!${dialog}?.querySelector("details:not([open])") && ${dialog}.innerText.includes("默认在四个内置站点中自动选择")`);
    await click(`document.querySelector('#encrypted-host:not([disabled])')`);
    await eventually(`document.querySelector('[role="listbox"] [role="option"][data-disabled]')?.innerText.includes('版本过低') === true`);
    await screenshot("reality-light-host.png");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await eventually(`!document.querySelector('[role="listbox"]')`);
    await click(`${dialog}.querySelector('summary')`);
    await click("document.querySelector('#reality-site-mode')");
    await eventually(`!![...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('手动选择候选站点'))`);
    await screenshot("reality-manual-mode.png");
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('手动选择候选站点'))`);
    await click("document.querySelector('#reality-preset')");
    await eventually(`JSON.stringify([...document.querySelectorAll('[role="option"]:not([data-disabled])')].map(el => el.textContent.trim())) === JSON.stringify(['www.nvidia.com','www.amd.com','www.apple.com','www.intel.com'])`);
    await screenshot("reality-presets.png");
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.trim() === 'www.amd.com')`);
    await click("document.querySelector('#reality-site-mode')");
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('自定义站点'))`);
    await eventually(`!!${dialog}.querySelector('input[name=serverName]') && !!${dialog}.querySelector('input[name=coverIP]') && !${dialog}.querySelector('input[name=coverAuthorized]')`);

    stage = "dark Hysteria defaults to the configured public domain";
    await evaluate("localStorage.setItem('forwardx-theme', 'dark')");
    await openResource("Hysteria2");
    await eventually(`document.documentElement.classList.contains('dark') && document.querySelector('#hysteria-domain-source')?.innerText.includes('平台公共域名')`);
    await eventually(`document.querySelector('#hysteria-zone')?.innerText.includes('hy.fixture.example') && !${dialog}.querySelector('input[name=prefix]')`);
    await click("document.querySelector('#hysteria-zone')");
    await eventually(`document.querySelector('[role="listbox"]')?.innerText.includes('hy.fixture.example')`);
    await screenshot("hysteria-dark-public-domain.png");
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('hy.fixture.example'))`);
    await click("document.querySelector('#hysteria-domain-source')");
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('免域名'))`);
    await eventually(`${dialog}.innerText.includes('独立 CA') && !${dialog}.querySelector('input[name=domain]')`);
    await screenshot("hysteria-private-ca.png");
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
    await click("document.querySelector('#hysteria-domain-source')");
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('自定义域名'))`);
    await eventually(`!!${dialog}.querySelector('input[name=domain]') && document.documentElement.scrollWidth <= window.innerWidth`);
    await screenshot("hysteria-mobile-custom-domain.png");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 980, deviceScaleFactor: 1, mobile: false });
    await visit("/rules");
    await click(button("添加规则"));
    await click(`${dialog}.querySelector('[aria-labelledby="rule-port-resource"]')`);
    await click(`[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes('隔离测试 QUIC'))`);
    await click(`${dialog}.querySelector('summary')`);
    await click("document.querySelector('#hysteria-rule-hops')");
    await eventually(`document.querySelector('[role="listbox"]')?.innerText.includes('4 个端口（推荐）')`);
    await screenshot("hysteria-hop-rule.png");
    console.log("PASS: existing GOST default, shared Select in light/dark, mobile, REALITY manual controls and Hysteria public domain default");
    if (multiIngress) {
      async function browserRpc(route, data) {
        const body = JSON.stringify({ json: data });
        const result = await evaluate(`(async () => {
          const res = await fetch('/api/trpc/' + ${JSON.stringify(route)}, {method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(body)}});
          return {ok: res.ok, body: await res.json()};
        })()`);
        assert.equal(result.ok, true, JSON.stringify(result.body?.error?.json?.message ?? route));
        return result.body?.result?.data?.json;
      }
      await send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
      stage = "multi-ingress host form";
      await visit("/hosts?hostId=1");
      const mode = `[...${dialog}.querySelectorAll('label')].find(el => el.textContent.includes('多入口地址模式'))?.querySelector('[role="switch"]')`;
      await eventually(`${mode}?.getAttribute('aria-checked') === 'false'`);
      await click(mode);
      for (const [index, [label, address]] of [
        ["电信", "192.0.2.10"], ["联通", "192.0.2.11"], ["移动", "192.0.2.12"], ["域名", "ingress.example.test"],
      ].entries()) {
        await click(button("添加入口地址", dialog));
        for (const [caption, value] of [["入口名称", label], ["客户端 IPv4 或域名", address]]) {
          const input = `[...${dialog}.querySelectorAll('label')].filter(el => el.textContent.trim() === ${JSON.stringify(caption)})[${index}]?.querySelector('input')`;
          await eventually(`!!${input}`);
          await evaluate(`${input}.focus()`);
          await send("Input.insertText", { text: value });
        }
      }
      await click(`[...${dialog}.querySelectorAll('button')].filter(el => el.textContent.trim() === '设为默认')[1]`);
      await screenshot("multi-ingress-host.png");
      await click(button("保存", dialog));
      await eventually(`!${dialog}`);

      stage = "old Agent diagnostics stays explicitly unsupported";
      await visit("/hosts?hostId=1");
      const diagnostic = `[...${dialog}.querySelectorAll('summary')].find(el => el.textContent.trim() === '只读网络诊断')`;
      await click(diagnostic);
      await eventually(`${dialog}?.innerText.includes('当前 Agent 或接入方式不支持网络诊断')`);
      await screenshot("host-network-diagnostics.png");

      stage = "one IPv4 port resource and scoped rule with all connection aliases";
      const { id: resourceId } = await browserRpc("forwardGroups.create", { name: "浏览器 GOST 单机资源", groupMode: "port", groupType: "host",
        forwardType: "gost", members: [{ memberType: "host", hostId: 1, isEnabled: true }] });
      const { sourcePort } = await browserRpc("rules.create", { name: "同一规则三网接入", forwardGroupId: resourceId, protocol: "tcp", forwardType: "gost",
        sourcePort: 0, targetIp: "198.51.100.50", targetPort: 443 });
      assert.ok(sourcePort > 0);
      await visit("/tunnels?tab=ports");
      const card = title => `[...document.querySelectorAll('[data-theme-part="card"]')].find(el => [...el.querySelectorAll('p,h3')].some(item => item.textContent.trim() === ${JSON.stringify(title)}))`;
      await click(button("转发规则", `(${card("浏览器 GOST 单机资源")} || document.createElement('div'))`));
      const scoped = `document.querySelector('section[aria-label="关联转发规则"]')`;
      await eventually(`location.pathname === '/tunnels' && ${scoped}?.innerText.includes('同一规则三网接入')`);
      for (const address of ["192.0.2.10", "192.0.2.11", "192.0.2.12", "ingress.example.test"]) {
        await eventually(`${scoped}?.innerText.includes(${JSON.stringify(address + ":" + sourcePort)})`);
      }
      await click(button("复制全部地址", scoped));
      assert.equal(await evaluate("navigator.clipboard.readText()"), ["192.0.2.12", "192.0.2.10", "192.0.2.11", "ingress.example.test"]
        .map(address => address + ":" + sourcePort).join("\n"));
      await screenshot("scoped-port-rules.png");
      await click(`${scoped}?.querySelector('button[aria-label="编辑"]')`);
      await eventually(`${dialog}?.innerText.includes('编辑规则')`);
      await eventually(`[...${dialog}.querySelectorAll('input')].some(el => el.value === ${JSON.stringify(String(sourcePort))})`);
      await click(button("取消", dialog));
      await eventually(`!${dialog}`);

      stage = "encrypted resource rename and in-place linked rules";
      await visit("/tunnels?tab=ports");
      const hyCard = `(${card("隔离测试 QUIC")} || document.createElement('div'))`;
      await eventually(`!!(${button("编辑资源", hyCard)})`);
      await evaluate(`(${button("编辑资源", hyCard)}).click()`);
      await eventually(`${dialog}?.querySelector('h2')?.innerText === '编辑资源'`);
      await fillField("资源名称", "隔离 QUIC 已编辑");
      await click(button("保存", dialog));
      await eventually(`!!(${card("隔离 QUIC 已编辑")})`);
      await eventually(`!${dialog}`);
      await evaluate(`(${button("转发规则", `(${card("隔离 QUIC 已编辑")} || document.createElement('div'))`)}).click()`);
      await eventually(`location.pathname === '/tunnels' && document.body.innerText.includes('暂无关联转发规则')`);
      await screenshot("encrypted-resources-inline.png");
      console.log("PASS: multi-ingress host, scoped rules, alias list and clipboard, old Agent diagnostics, encrypted resource editing");
    }

  } else if (hysteria) {
    stage = "three port forwarding choices";
    await visit("/tunnels?tab=ports");
    await click(button("新增"));
    const tool = `${dialog}?.querySelector('[aria-labelledby="port-forwarding-tool"]')`;
    await eventually(`${tool}?.textContent.trim() === "GOST 普通转发"`);
    await click(tool);
    await eventually(`(() => {
      const options = [...document.querySelectorAll('[role="option"]')].map(node => node.textContent.trim());
      return ["GOST 普通转发","VLESS + REALITY","Hysteria2"].every(option => options.includes(option));
    })()`);
    await screenshot("encrypted-port-tools.png");
    await click(`[...document.querySelectorAll('[role="option"]')].find(item => item.textContent.trim() === "VLESS + REALITY")`);
    await eventually(`!!${dialog}?.querySelector("details:not([open]) input[name=cover]") && ${dialog}.innerText.includes("自动从已授权站点库")`);
    await screenshot("vless-reality-create.png");
    await click(tool);
    await click(`[...document.querySelectorAll('[role="option"]')].find(item => item.textContent.trim() === "Hysteria2")`);
    await eventually(`!!${dialog}?.querySelector('input[name=domain]') && !${dialog}.querySelector('input[name=cover]')`);
    await screenshot("hysteria-resource.png");

    stage = "the existing forwarding rule dialog";
    await visit("/rules");
    await click(button("添加规则"));
    await eventually(`!!${dialog}?.querySelector('[aria-labelledby="rule-port-resource"]')`);
    const resources = `${dialog}?.querySelector('[aria-labelledby="rule-port-resource"]')`;
    await click(resources);
    await click(`[...document.querySelectorAll('[role="option"]')].find(item => item.textContent.includes("隔离测试 QUIC"))`);
    await eventually(`${dialog}?.innerText.includes("入口 UDP 端口") && !${dialog}.innerText.includes("分享链接")`);
    for (const [name,value] of Object.entries({name:"隔离规则示例",port:"24443",ip:"11.77.55.81",targetPort:"8081"})) {
      await evaluate(`${dialog}.querySelector('input[name="${name}"]').focus()`);
      await send("Input.insertText", { text: value });
    }
    await screenshot("unified-forward-rule.png");
    await visit("/help#vless-reality");
    await eventually(`!!document.querySelector("#vless-reality") && !!document.querySelector("#hysteria-forwarding")`);
    console.log("PASS: three forwarding tools, automatic REALITY, unified rule creation and local help");
  } else if (reality) {
    stage = "port forwarding defaults and VLESS resource screen";
    await visit("/tunnels?tab=ports");
    await click(button("新增"));
    const tool = `${dialog}?.querySelector('[aria-labelledby="port-forwarding-tool"]')`;
    await eventually(`${tool}?.textContent.trim() === "GOST 普通转发"`);
    await click(tool);
    await click(`[...document.querySelectorAll('[role="option"]')].find(item => item.textContent.trim() === "VLESS + REALITY")`);
    await eventually(`!!${dialog}?.querySelector('input[name="cover"]') && ${dialog}.querySelector('input[name="rate"]').value === "0"`);
    await screenshot("vless-reality-create.png");
    await click(button("取消", dialog));
    await visit("/help#vless-reality");
    await eventually(`!!document.querySelector("#vless-reality")`);
    console.log("PASS: VLESS resource picker, GOST default, limits and local help");
  } else if (httpsProxy === "create") {
    stage = "actual HTTPS proxy creation in the panel";
    await visit("/https-proxy");
    await click(button("创建代理"));
    await choose("部署服务器", "proxy-node");
    const creds = JSON.parse(process.env.FORWARDMAX_BROWSER_PROXY_CREDENTIALS);
    const fields = {
      "https-proxy-name": "验收 · HTTPS 代理",
      "https-proxy-domain": "sg01.proxy.fixture.example",
      "https-proxy-port": "18443",
      "https-proxy-user": creds.username,
      "https-proxy-password": creds.password,
    };
    for (const [id, value] of Object.entries(fields).slice(0, 3)) {
      await evaluate(`document.getElementById(${JSON.stringify(id)}).focus(); document.activeElement.select()`);
      await send("Input.insertText", { text: value });
    }
    await click(button("检测配置", dialog));
    await retry(async () => assert.ok((await evaluate(`${dialog}?.innerText ?? ''`)).includes("主机、DNS 和端口检测通过")), 16, 300);
    await screenshot("https-proxy-create.png");
    for (const [id, value] of Object.entries(fields).slice(3)) {
      await evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
      await send("Input.insertText", { text: value });
    }
    await click(button("创建代理", dialog));
    await retry(async () => assert.equal(await evaluate(`${dialog}?.innerText.includes("验收 · HTTPS 代理") === true`), true), 22, 400);
  } else if (httpsProxy === "phase02") {
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    stage = "public domains and delegated permissions";
    await visit("/https-proxy");
    await click(button("公共域名与授权"));
    await eventually(`${dialog}?.innerText.includes("cc.fixture.example") && ${dialog}.innerText.includes("公共域名授权")`);
    await screenshot("https-proxy-public-domains.png");
    stage = "host card network group and bandwidth details";
    await visit("/hosts");
    await eventually(`!!document.querySelector('section[aria-label="网络流量"]')`);
    await screenshot("hosts-network-traffic.png");
    await click(button("查看带宽详情"));
    await eventually(`${dialog}?.innerText.includes("带宽详情") === true`);
    if (process.env.FORWARDMAX_FINAL_ACCEPTANCE === "1") {
      stage = "narrow host card network layout";
      await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await visit("/hosts");
      await eventually(`(() => { const box = document.querySelector('section[aria-label="网络流量"]');
        return box && box.getBoundingClientRect().right <= 390 && box.scrollWidth <= box.clientWidth + 1; })()`);
      await screenshot("hosts-network-traffic-narrow.png");
      await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
    stage = "independent host email settings";
    const hostId = await evaluate(`(async () => (await (await fetch("/api/trpc/httpsProxy.hosts")).json()).result.data.json[0].id)()`);
    await visit("/hosts?hostId=" + hostId);
    await click(`[...document.querySelectorAll('[role="tab"]')].find(item => item.textContent.includes("其他配置"))`);
    await eventually(`[...${dialog}.querySelectorAll('label')].filter(item => item.textContent === "邮件").length === 2`);
    await evaluate(`[...${dialog}.querySelectorAll('label')].find(item => item.textContent === "邮件").scrollIntoView({block:"center"})`);
    await screenshot("host-email-reminders.png");
  } else if (httpsProxy === "share") {
    stage = "copy share links from the actual proxy details dialog";
    await visit("/https-proxy");
    await click(button("查看与复制"));
    await eventually(`!!(${button("复制 v2rayN 专用链接", dialog)})`);
    if (process.env.FORWARDMAX_V2RAYN_SCREENSHOT === "1") await screenshot("https-proxy-share.png");
    await click(button("复制标准 HTTPS 链接", dialog));
    const clipboard = () => execFileSync("xclip", ["-selection", "clipboard", "-out"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    await retry(() => assert.ok(clipboard().startsWith("https://"), "standard HTTPS link was not copied"), 6, 250);
    await click(button("复制 v2rayN 专用链接", dialog));
    const link = await retry(() => {
      const value = clipboard();
      assert.ok(/^v2rayn:\/\/http\/[a-zA-Z0-9_-]+$/.test(value), "v2rayN link missing from the desktop clipboard");
      return value;
    }, 6, 250);
    writeFileSync(shareFile, link, { mode: 0o600 });
  } else if (httpsProxy === "running") {
    stage = "show verified HTTPS proxy and keep credentials hidden";
    await visit("/https-proxy");
    await eventually(`document.body.innerText.includes("验收 · HTTPS 代理") && document.body.innerText.includes("已运行")`);
    await screenshot("https-proxy-running.png");
    await click(button("查看与复制"));
    await eventually(`document.body.innerText.includes("实际连通性验证") && document.body.innerText.includes("IPv4 11.77.31.21")`);
    await screenshot("https-proxy-details.png");
    const creds = JSON.parse(process.env.FORWARDMAX_BROWSER_PROXY_CREDENTIALS);
    assert.equal(await evaluate(`document.body.innerText.includes(${JSON.stringify(creds.password)})`), false);
    await click(button("查看凭据", dialog));
    await eventually(`${dialog}?.innerText.includes(${JSON.stringify(creds.password)}) === true`);
    await click(button("隐藏凭据", dialog));
    await eventually(`!${dialog}?.innerText.includes(${JSON.stringify(creds.password)})`);
  } else if (finishing === "create") {
    stage = "create GOST using the actual port forwarding form";
    await visit("/tunnels?tab=ports");
    await click(button("新增"));
    await fillField("端口转发名称", "验收 · 浏览器新增端口转发");
    await choose("所属主机", "exit-a", true);
    await choose("所属主机", "entry", true);
    await eventually(`!![...${dialog}.querySelectorAll('label')].find(label => label.textContent === '转发工具' && label.parentElement.textContent.toLowerCase().includes('gost') && !label.parentElement.querySelector('[role="combobox"]'))`);
    assert.equal(await evaluate(`${field("资源限速", "input")}.value`), "0");
    assert.equal(await evaluate(`${field("流量倍率", "input")}.value`), "1");
    await click(`[...${dialog}.querySelectorAll('button')].find(button => button.textContent.includes('高级设置'))`);
    await eventually(`[...${dialog}.querySelectorAll('label')].filter(label => /[收送] PROXY/.test(label.textContent)).map(label => label.querySelector('button').getAttribute('aria-checked')).join('/') === 'false/false'`);
    await evaluate(`${field("端口转发名称", "input")}.parentElement.scrollIntoView({block:'start'})`);
    await screenshot("port-forward-default.png");
    await click(button("创建", dialog));
    await eventually(`!${dialog} && document.body.innerText.includes("验收 · 浏览器新增端口转发")`);

    stage = "edit legacy Realm using the browser without changing the tool or PROXY";
    const editLegacy = `[...document.querySelectorAll('tr,.action-card')].find(row => row.checkVisibility() && row.textContent.includes("验收旧 Realm 资源") && row.querySelector('button[aria-label="编辑"]'))?.querySelector('button[aria-label="编辑"]')`;
    await eventually(`!!(${editLegacy})?.checkVisibility() && document.body.style.pointerEvents !== 'none'`);
    await evaluate(`(${editLegacy}).click()`);
    await eventually(`!!${dialog}?.checkVisibility()`);
    assert.equal(await evaluate(`${field("资源限速", "input")}.value`), "13");
    assert.equal(await evaluate(`${field("流量倍率", "input")}.value`), "1.25");
    await fillField("端口转发名称", "验收旧 Realm 资源（已编辑）");
    await click(button("保存", dialog));
    await eventually(`!${dialog} && document.body.innerText.includes("验收旧 Realm 资源（已编辑）")`);

    stage = "check strategy-dependent tunnel form guidance";
    await visit("/tunnels?tab=tunnels");
    await click(button("新增"));
    const hasGuidance = text => `[...document.querySelectorAll('[data-testid="tunnel-exit-strategy-help"]')].some(el => el.checkVisibility() && el.textContent.includes(${JSON.stringify(text)}))`;
    await eventually(hasGuidance("使用主机链路中的固定出口"));
    await eventually(`document.body.innerText.includes('入口组（可选）') && document.body.innerText.includes('不按实时带宽分配入口')`);
    await choose("出口组", "原生出口轮询验收");
    await eventually(hasGuidance("新连接在可用出口之间轮流分配"));
    await screenshot("tunnel-strategy.png");
    await choose("出口组", "验收主备组");
    await eventually(hasGuidance("优先使用首选出口，故障时使用其他可用成员"));

    stage = "save a legacy direct rule without selecting a port resource";
    await visit("/rules");
    const editRule = `[...document.querySelectorAll('tr,.action-card')].find(row => row.checkVisibility() && row.textContent.includes("验收 · 旧规则") && row.querySelector('button[aria-label="编辑"]'))?.querySelector('button[aria-label="编辑"]')`;
    await eventually(`!!(${editRule})?.checkVisibility()`);
    await evaluate(`(${editRule}).click()`);
    await eventually(`${dialog}?.innerText.includes('直接保存会保留当前主机和转发工具。') === true`);
    await fillField("规则名称", "验收 · 旧规则（已编辑）");
    await click(button("保存", dialog));
    await eventually(`!${dialog} && document.body.innerText.includes("验收 · 旧规则（已编辑）")`);
  } else if (finishing === "monitor") {
    stage = "verify automatic rule visibility and hidden manual business actions";
    await visit("/monitoring/rules");
    await eventually(`document.body.innerText.includes("验收 · 规则自动监控") && document.body.innerText.includes("验收 · 私网 FXP 实流") && document.body.innerText.includes("Mbps")`);
    assert.equal(await evaluate(`[...document.querySelectorAll('button')].some(item => item.checkVisibility() && /新增主播业务|绑定业务|编辑业务|业务优先级/.test(item.textContent + ' ' + (item.title || '')))`), false);
    await screenshot("rule-live-monitoring.png");
  } else if (nativeOrigin) {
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
  console.error("::error title=Panel browser test::" + (stage + ": " + String(error.message).split("\n")[0]).replaceAll("%", "%25"));
  process.exitCode = 1;
} finally {
  ws?.close();
  if (browser) { browser.kill(); await wait(600); }
  rmSync(profile, { recursive: true, force: true });
  if (started) docker("rm", "-fv", id);
}
