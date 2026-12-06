import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { retry } from "./phase031-workload.mjs";

const [xray, gost] = process.argv.slice(2);
assert.ok(xray && gost);
const run = promisify(execFile);
const work = mkdtempSync(join(tmpdir(), "fmx-transparent-"));
const address = "127.0.0.1";
const expected = randomBytes(16).toString("hex");
const children = [];
const open = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, address, () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));
async function port() {
  const socket = createServer();
  const result = await open(socket);
  await close(socket);
  return result;
}
function start(bin, args) {
  const child = spawn(bin, args, { stdio: "ignore" });
  child.on("error", error => { child.startError = error; });
  children.push(child);
  return child;
}
function startXray(config) {
  const path = join(work, randomUUID() + ".json");
  writeFileSync(path, JSON.stringify({ log: { loglevel: "warning" }, ...config }), { mode: 0o600 });
  return start(xray, ["run", "-c", path]);
}
function available(child, port) {
  return retry(() => new Promise((resolve, reject) => {
    if (child.startError || child.exitCode !== null) return reject(child.startError || new Error("fixture runtime exited"));
    const socket = connect({ host: address, port, family: 4 });
    socket.once("error", reject);
    socket.once("connect", () => { socket.destroy(); resolve(); });
  }), 10, 100);
}
const web = createServer(socket => {
  socket.on("error", () => {});
  socket.once("data", () => socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${expected.length}\r\nConnection: close\r\n\r\n${expected}`));
});
try {
  const origin = await open(web);
  for (const protocol of ["shadowsocks", "vmess"]) {
    const landing = await port();
    const listener = await port();
    const method = "chacha20-ietf-poly1305";
    const password = randomBytes(20).toString("hex");
    const id = randomUUID();
    const service = startXray({
      inbounds: [{ listen: address, port: landing, protocol, settings: protocol === "shadowsocks"
        ? { method, password, network: "tcp" } : { clients: [{ id }] } }],
      // The installed Xray denies loopback by default. Allow just this isolated origin.
      outbounds: [{ protocol: "freedom", settings: { finalRules: [
        { action: "allow", network: "tcp", ip: ["127.0.0.1/32"], port: String(origin) },
      ] } }],
    });
    await available(service, landing);
    const relay = start(gost, ["-L", `tcp://${address}:${listener}/${address}:${landing}`]);
    await available(relay, listener);
    async function request(endpoint, valid) {
      const local = await port();
      const out = protocol === "shadowsocks"
        ? { servers: [{ address, port: endpoint, method, password: valid ? password : randomUUID() }] }
        : { vnext: [{ address, port: endpoint, users: [{ id: valid ? id : randomUUID(), security: "auto" }] }] };
      const client = startXray({
        inbounds: [{ listen: address, port: local, protocol: "socks", settings: { auth: "noauth" } }],
        outbounds: [{ protocol, settings: out }],
      });
      try {
        await available(client, local);
        return await run("curl", ["-q", "-4fsS", "--noproxy", "", "--max-time", "2",
          "--socks5", `${address}:${local}`, `http://${address}:${origin}/`]);
      } finally {
        client.kill();
      }
    }
    assert.equal((await request(landing, true)).stdout, expected);
    assert.equal((await request(listener, true)).stdout, expected);
    await assert.rejects(request(listener, false), /curl:/);
    relay.kill();
    service.kill();
    console.log(`PASS: native ${protocol} verified with unchanged credentials and IPv4 GOST forwarding. Invalid credentials rejected.`);
  }
} finally {
  for (const child of children) child.kill();
  web.close();
  rmSync(work, { recursive: true, force: true });
}
