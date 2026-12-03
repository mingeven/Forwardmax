import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { retry } from "./phase031-workload.mjs";

const command = (file, args, options) => execFileSync(file, args, { encoding: "utf8", timeout: 5000, ...options });

export function v2rayNFixture(binary, ca, evidence) {
  const appDir = dirname(binary);
  const profileDir = join(appDir, "guiConfigs");
  const dbFile = join(profileDir, "guiNDB.db");
  const configFile = join(profileDir, "guiNConfig.json");
  let app, window;

  function stop() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return Promise.resolve();
    const ended = once(app, "exit");
    app.kill();
    return ended;
  }

  async function start() {
    app = spawn(binary, [], { cwd: appDir, stdio: "ignore",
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
    const output = await retry(() => {
      const paths = readdirSync(appDir, { recursive: true }).filter(path => path.split("/").at(-1) === "config.json");
      const configs = paths.map(path => {
        try { return JSON.parse(readFileSync(join(appDir, path), "utf8")); } catch { return {}; }
      });
      const active = configs.find(value => value.outbounds?.some(entry => entry.protocol === "http" && entry.settings?.port === expected.Port));
      assert.ok(active, "v2rayN-generated Xray outbound config pending");
      const outbound = active.outbounds.find(entry => entry.protocol === "http" && entry.settings?.port === expected.Port);
      assert.ok(outbound.settings.user === expected.Username && outbound.settings.pass === expected.Password, "wrong Xray credentials");
      assert.equal(outbound.streamSettings.security, "tls");
      assert.equal(outbound.streamSettings.network, "raw");
      assert.equal(outbound.streamSettings.tlsSettings.serverName, expected.Sni);
      assert.deepEqual(outbound.streamSettings.tlsSettings.alpn, ["http/1.1"]);
      assert.ok(outbound.streamSettings.tlsSettings.allowInsecure !== true);
      const inbound = active.inbounds.find(entry => ["mixed", "socks"].includes(entry.protocol));
      assert.ok(inbound?.port, "Xray local proxy inbound pending");
      return command("curl", ["-q", "-4fsS", "--max-time", "3", "--noproxy", "", "--socks5-hostname",
        "127.0.0.1:" + inbound.port, "--cacert", ca, "https://api.ipify.org"], { stdio: ["ignore", "pipe", "ignore"] }).trim();
    }, 16, 450);
    assert.equal(output, targetIp);
  }

  function screenshot() {
    command("import", ["-window", window, join(evidence, "v2rayn-import.png")], { stdio: ["ignore", "ignore", "ignore"] });
  }
  return { importLink, request, screenshot, stop };
}
