import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { connect } from "node:tls";
import { TRPCError } from "@trpc/server";
import { quoteIdentifier as q } from "./dbCompat";
import { executeRaw, insertAndGetId, queryRaw } from "./dbRuntime";
import { publicProxyIPv4 } from "./httpsProxyProbe";
import { withKeyedTaskLock } from "./keyedTaskLock";

type RealitySite = { id: number; serverName: string; enabled: boolean | number };
const table = q("reality_sites");
const maxSites = 32;
export const realitySites = () => queryRaw<RealitySite>(`SELECT * FROM ${table} ORDER BY ${q("id")}`);

export function saveRealitySite(serverName: string, enabled: boolean) {
  return withKeyedTaskLock("reality-authorized-sites", async () => {
    const sites = await realitySites();
    const existing = sites.find(site => site.serverName === serverName);
    if (existing) {
      await executeRaw(`UPDATE ${table} SET ${q("enabled")} = ? WHERE ${q("id")} = ?`, [enabled, existing.id]);
      return existing.id;
    }
    if (sites.length >= maxSites) throw new TRPCError({ code: "CONFLICT", message: "站点库已达上限。" });
    return insertAndGetId("reality_sites", { serverName, enabled });
  });
}

function coverAddresses(domain: string) {
  const dns = new Resolver({ timeout: 1200, tries: 1 });
  const servers = dns.getServers().filter(server => isIP(server) === 4 || /^\d+(?:\.\d+){3}:\d+$/.test(server));
  if (!servers.length) return Promise.resolve([]);
  dns.setServers(servers);
  return dns.resolve4(domain + ".");
}

function tls13(address: string, serverName: string) {
  return new Promise<boolean>(resolve => {
    const socket = connect({ host: address, port: 443, servername: serverName,
      minVersion: "TLSv1.3", rejectUnauthorized: true, ALPNProtocols: ["h2", "http/1.1"] });
    const timer = setTimeout(() => finish(false), 2400);
    function finish(ok: boolean) { clearTimeout(timer); socket.destroy(); resolve(ok); }
    socket.once("error", () => finish(false));
    socket.once("secureConnect", () => finish(socket.authorized));
  });
}

export async function selectRealitySite(
  ingress: string, manual?: { coverIP: string; serverName: string },
  verify = tls13, resolve4 = coverAddresses,
) {
  if (manual) {
    if (manual.coverIP === ingress || !publicProxyIPv4(manual.coverIP) || !await verify(manual.coverIP, manual.serverName)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "手动站点的 IPv4 或 TLS 1.3 证书验证失败。" });
    }
    return { ...manual, coverSiteId: null, coverCheckedAt: Date.now() };
  }
  const sites = (await realitySites()).filter(site => site.enabled);
  for (let offset = 0; offset < sites.length; offset += 8) {
    const checks = await Promise.all(sites.slice(offset, offset + 8).map(async site => {
      const ips = (await resolve4(site.serverName).catch(() => [])).filter(ip => ip !== ingress && publicProxyIPv4(ip));
      const addresses = Array.from(new Set(ips)).slice(0, 4);
      const valid = await Promise.all(addresses.map(ip => verify(ip, site.serverName)));
      const address = addresses.find((_, index) => valid[index]);
      return address ? { coverIP: address, serverName: site.serverName, coverSiteId: site.id, coverCheckedAt: Date.now() } : null;
    }));
    const selected = checks.find(check => check !== null);
    if (selected) return selected;
  }
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: "没有通过 IPv4 和 TLS 1.3 检查的已授权站点。请检查站点库或使用高级手动配置。" });
}
