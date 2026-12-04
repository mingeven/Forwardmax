import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import { connect, isIP } from "node:net";
import { isRestrictedIp } from "./ssrf";

const egressProbe = "api.ipify.org";

export function publicProxyIPv4(ip: string) {
  return isIP(ip) === 4 && !isRestrictedIp(ip, false) && ip !== "168.63.129.16";
}

export function tcpProxyStatus(ip: string, port: number): Promise<string> {
  if (!publicProxyIPv4(ip)) return Promise.resolve("dns_error");
  return new Promise(resolve => {
    const socket = connect({ host: ip, port, family: 4 });
    const finish = (status: string) => { socket.destroy(); resolve(status); };
    socket.setTimeout(3500, () => finish("timeout"));
    socket.once("connect", () => finish("ok"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" ? "refused" :
      error.code === "ETIMEDOUT" ? "timeout" : "unreachable"));
  });
}

export function tlsProxyStatus(node: { publicIp: string; domain: string; port: number }): Promise<string> {
  if (!publicProxyIPv4(node.publicIp)) return Promise.resolve("invalid");
  return new Promise(resolve => {
    const socket = tls.connect({
      host: node.publicIp, port: Number(node.port), servername: node.domain, rejectUnauthorized: true,
      checkServerIdentity: (_host, cert) => tls.checkServerIdentity(node.domain, cert), ALPNProtocols: ["http/1.1"],
    });
    const deadline = setTimeout(() => finish("unreachable"), 4000);
    const finish = (status: string) => { clearTimeout(deadline); socket.destroy(); resolve(status); };
    socket.once("error", () => finish("invalid"));
    socket.once("secureConnect", () => {
      const expiry = Date.parse(socket.getPeerCertificate().valid_to);
      finish(!Number.isFinite(expiry) ? "invalid" : expiry - Date.now() <= 30 * 86_400_000 ? "expiring" : "ok");
    });
  });
}

/** Control-plane probe only. The browser data path never uses this connection. */
export async function verifyHttpsProxy(
  node: { publicIp: string; domain: string; port: number },
  credentials: { username: string; password: string },
): Promise<string> {
  if (!publicProxyIPv4(node.publicIp)) throw new Error("invalid proxy address");
  const signal = AbortSignal.timeout(12_000);
  const remote = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const req = https.request({
      host: node.publicIp, port: node.port, family: 4, servername: node.domain,
      method: "CONNECT", path: `${egressProbe}:443`, agent: false, signal,
      rejectUnauthorized: true,
      checkServerIdentity: (_host, cert) => tls.checkServerIdentity(node.domain, cert),
      headers: {
        Host: `${egressProbe}:443`,
        "Proxy-Authorization": "Basic " + Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64"),
      },
    });
    req.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error("proxy rejected HTTPS CONNECT"));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.once("error", reject);
    req.end();
  });
  const target = tls.connect({ socket: remote, servername: egressProbe, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] });
  const abort = () => target.destroy(new Error("proxy probe timed out"));
  signal.addEventListener("abort", abort, { once: true });
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => target;
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      target.once("secureConnect", resolve);
      target.once("error", reject);
    });
    return await new Promise<string>((resolve, reject) => {
      const req = http.get({ host: egressProbe, agent, path: "/", signal, headers: { Connection: "close" } }, response => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 128) req.destroy(new Error("oversized probe response"));
        });
        response.once("error", reject);
        response.once("end", () => {
          const ip = body.trim();
          if (response.statusCode !== 200 || !publicProxyIPv4(ip)) {
            reject(new Error("probe did not return public IPv4"));
          } else resolve(ip);
        });
      });
      req.once("error", reject);
    });
  } finally {
    signal.removeEventListener("abort", abort);
    agent.destroy();
    target.destroy();
  }
}
