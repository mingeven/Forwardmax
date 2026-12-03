import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { retry } from "./phase031-workload.mjs";

const command = (file, args, options) => execFileSync(file, args, { encoding: "utf8", timeout: 5000, ...options });

export function v2rayNFixture(binary, ca, evidence) {
  const appDir = dirname(binary);
  const profileDir = join(appDir, "guiConfigs");
  const dbFile = join(profileDir, "guiNDB.db");
  const configFile = join(profileDir, "guiNConfig.json");
  let app, window;
  const xray = readdirSync(appDir, { recursive: true }).find(path => path.split("/").at(-1) === "xray");
  assert.ok(xray, "Xray is missing from the official v2rayN package");

  function stop() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return Promise.resolve();
    const ended = once(app, "exit");
    try { process.kill(-app.pid, "SIGTERM"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    return ended;
  }

  async function start() {
    app = spawn(binary, [], { cwd: appDir, stdio: "ignore", detached: true,
      env: { ...process.env, V2RAYN_LOCAL_APPLICATION_DATA_V2: "0", SSL_CERT_FILE: ca, XDG_CURRENT_DESKTOP: "XFCE" } });
    app.on("error", () => {});
    window = await retry(() => {
      const windows = command("xdotool", ["search", "--onlyvisible", "--pid", String(app.pid)], { stdio: ["ignore", "pipe", "ignore"] });
      assert.ok(windows.trim());
      return windows.trim().split("\n").at(-1);
    }, 17, 300);
    command("xdotool", ["windowmove", window, "12", "12", "windowsize", window, "1360", "875", "windowfocus", window]);
  }

  async function importLink(link, expected) {
    if (!app) await start();
    command("xclip", ["-selection", "clipboard", "-in"], { input: link, stdio: ["pipe", "ignore", "ignore"] });
    command("xdotool", ["windowfocus", window, "key", "--clearmodifiers", "ctrl+v"]);
    return retry(() => {
      assert.ok(existsSync(dbFile), "v2rayN profile database pending");
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const row = db.prepare("SELECT * FROM ProfileItem WHERE Remarks = ? AND Port = ? AND Username = ? ORDER BY rowid DESC LIMIT 1")
          .get(expected.Remarks, expected.Port, expected.Username);
        assert.ok(row, "v2rayN did not save the clipboard profile");
        for (const key of ["Remarks", "Address", "Port", "Username", "Password", "CoreType", "ConfigType", "ConfigVersion",
          "StreamSecurity", "Network", "Sni", "Alpn", "AllowInsecure"]) {
          assert.ok(row[key] === expected[key], "v2rayN profile mismatch: " + key);
        }
        return row.IndexId;
      } finally { db.close(); }
    }, 12, 300);
  }

  async function request(indexId, expected, targetIp) {
    await stop();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.IndexId = indexId;
    writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    await start();
    const outbound = await retry(() => {
      const paths = readdirSync(appDir, { recursive: true }).filter(path => path.split("/").at(-1) === "config.json");
      const configs = paths.map(path => {
        try { return JSON.parse(readFileSync(join(appDir, path), "utf8")); } catch { return {}; }
      });
      const candidate = configs.flatMap(value => value.outbounds ?? []).find(entry =>
        entry.protocol === "http" && entry.settings?.port === expected.Port &&
        entry.settings.user === expected.Username && entry.settings.pass === expected.Password);
      assert.ok(candidate, "v2rayN-generated Xray outbound config pending");
      assert.equal(candidate.streamSettings.security, "tls");
      assert.equal(candidate.streamSettings.network, "raw");
      assert.equal(candidate.streamSettings.tlsSettings.serverName, expected.Sni);
      assert.deepEqual(candidate.streamSettings.tlsSettings.alpn, ["http/1.1"]);
      assert.ok(candidate.streamSettings.tlsSettings.allowInsecure !== true);
      return candidate;
    }, 14, 400);

    // Use the client's exact outbound with an isolated local SOCKS listener.
    // The test only needs this route and does not use the desktop's global routing rules.
    const listener = createServer();
    await new Promise((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const coreFile = join(profileDir, "forwardmax-acceptance.json");
    writeFileSync(coreFile, JSON.stringify({
      log: { loglevel: "warning" },
      inbounds: [{ listen: "127.0.0.1", port, protocol: "socks", settings: { auth: "noauth", udp: false } }],
      outbounds: [outbound],
    }), { mode: 0o600 });
    const cmd = join(appDir, xray);
    const env = { ...process.env, SSL_CERT_FILE: ca };
    const core = spawn(cmd, ["run", "-c", coreFile], { cwd: dirname(cmd), stdio: ["ignore", "pipe", "pipe"], env });
    let logs = "";
    core.on("error", error => { logs = error.code ?? "spawn failed"; });
    for (const stream of [core.stdout, core.stderr]) stream.on("data", chunk => { logs = (logs + chunk).slice(-1600); });
    try {
      const output = await retry(() => command("curl", ["-q", "-4fsS", "--max-time", "3", "--noproxy", "",
        "--socks5-hostname", "127.0.0.1:" + port, "--cacert", ca, "https://api.ipify.org"],
      { stdio: ["ignore", "pipe", "pipe"] }).trim(), 14, 450);
      assert.equal(output, targetIp);
    } catch (error) {
      const detail = [String(error.stderr || error.message), logs].join(" ")
        .replaceAll(expected.Username, "[redacted]").replaceAll(expected.Password, "[redacted]");
      throw new Error(detail);
    } finally {
      core.kill();
    }
  }

  async function screenshot() {
    await wait(700);
    command("import", ["-window", window, join(evidence, "v2rayn-import.png")], { stdio: ["ignore", "ignore", "ignore"] });
  }
  return { importLink, request, screenshot, stop };
}
