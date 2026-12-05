import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { connect } from "node:tls";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { httpsProxyDomain } from "../shared/httpsProxy";
import { quoteIdentifier as q } from "./dbCompat";
import { executeRaw, insertAndGetId, queryRaw } from "./dbRuntime";
import { publicProxyIPv4 } from "./httpsProxyProbe";
import { withKeyedTaskLock } from "./keyedTaskLock";
import approvedPresets from "./reality-presets.json";

type RealitySite = { id: number; serverName: string; enabled: boolean | number };
const table = q("reality_sites");
const maxSites = 32;
export const realitySites = () => queryRaw<RealitySite>(`SELECT * FROM ${table} ORDER BY ${q("id")}`);
const presetSchema = z.array(z.object({ serverName: httpsProxyDomain, authorization: z.string().trim().min(1) })).max(4)
  .refine(sites => new Set(sites.map(site => site.serverName)).size === sites.length, "预设站点域名不能重复");
export const realityPresets = presetSchema.parse(approvedPresets);
export const realitySuggestions = ["www.nvidia.com", "www.amd.com", "www.apple.com", "www.intel.com"] as const;
export const realityPresetBlocked = "没有可自动使用的已授权 REALITY 站点。请由管理员登记自管或已获授权的站点。";

type SiteChoice = { mode: "preset" | "custom"; serverName: string } | { coverIP: string; serverName: string };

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
  ingress: string, choice?: SiteChoice,
  verify = tls13, resolve4 = coverAddresses, presets = realityPresets,
) {
  if (choice && "coverIP" in choice) {
    if (choice.coverIP === ingress || !publicProxyIPv4(choice.coverIP) || !await verify(choice.coverIP, choice.serverName)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "手动站点的 IPv4 或 TLS 1.3 证书验证失败。" });
    }
    return { ...choice, coverSiteId: null, coverCheckedAt: Date.now() };
  }
  const candidates = await realitySites();
  const overrides = new Map(candidates.map(site => [site.serverName, site]));
  const packaged = presets.map(site => overrides.get(site.serverName) ?? { ...site, id: null, enabled: true });
  const packagedNames = new Set(presets.map(site => site.serverName));
  const approved = [...packaged, ...candidates.filter(site => !packagedNames.has(site.serverName))].filter(site => site.enabled);
  if (choice?.mode === "preset" && !approved.some(site => site.serverName === choice.serverName)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "所选域名不在已授权的站点中。" });
  }
  const sites = choice?.mode === "custom" ? [{ serverName: choice.serverName, id: null, enabled: true }] :
    (choice ? approved.filter(site => site.serverName === choice.serverName) : approved);
  if (!sites.length && !choice) throw new TRPCError({ code: "PRECONDITION_FAILED", message: realityPresetBlocked });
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
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: choice
    ? "所选站点不可用。请检查公网 IPv4、TLS 1.3 和证书，或选用其他已授权站点。"
    : "当前所有已授权候选站点均未通过公网 IPv4、TLS 1.3 或证书检查。请稍后重试。" });
}

export async function qualifyRealityPresets() {
  await Promise.all(realityPresets.map(async ({ serverName }) => {
    const candidates = (await coverAddresses(serverName)).filter(publicProxyIPv4).slice(0, 4);
    const checks = await Promise.all(candidates.map(ip => tls13(ip, serverName)));
    if (!checks.some(Boolean)) throw new Error(`预设站点 ${serverName} 未通过公网 IPv4、TLS 1.3 和证书检查。`);
  }));
}
