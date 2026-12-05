import { randomInt } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { httpsProxyDomain } from "../shared/httpsProxy";
import { quoteIdentifier as q } from "./dbCompat";
import { executeRaw, insertAndGetId, queryRaw } from "./dbRuntime";
import { publicProxyIPv4 } from "./httpsProxyProbe";
import { withKeyedTaskLock } from "./keyedTaskLock";
import bundledPresets from "./reality-presets.json";

type RealitySite = { id: number; serverName: string; enabled: boolean | number };
const table = q("reality_sites");
const maxSites = 32;
export const realitySites = () => queryRaw<RealitySite>(`SELECT * FROM ${table} ORDER BY ${q("id")}`);
export const realityPresets = z.array(httpsProxyDomain).length(4).parse(bundledPresets);
type SiteChoice = { mode: "preset" | "custom"; serverName: string } | { coverIP: string; serverName: string };
type VerifyIngress = (address: string, serverName: string) => Promise<boolean>;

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

async function coverAddresses(domain: string) {
  const dns = new Resolver({ timeout: 1200, tries: 1 });
  const servers = dns.getServers().filter(server => isIP(server) === 4 || /^\d+(?:\.\d+){3}:\d+$/.test(server));
  if (!servers.length) throw Object.assign(new Error("IPv4 DNS is unavailable"), { code: "NO_IPV4_RESOLVER" });
  dns.setServers(servers);
  return dns.resolve4(domain + ".");
}

async function checkCover(addresses: string[], serverName: string, verify: VerifyIngress): Promise<string> {
  try {
    return await Promise.any(addresses.map(async ip => {
      if (await verify(ip, serverName)) return ip;
      throw new Error("入口未通过 TLS 1.3 或证书校验");
    }));
  } catch (error) {
    const reasons = new Set<string>();
    if (error instanceof AggregateError) {
      for (const failure of error.errors) reasons.add(failure instanceof Error ? failure.message : "入口探测失败");
    }
    throw new Error([...reasons].join("、") || "入口探测失败");
  }
}

export async function selectRealitySite(
  ingress: string, choice: SiteChoice | undefined, verify: VerifyIngress, resolve4 = coverAddresses,
) {
  let names = [...realityPresets];
  let coverSiteId: number | null = null;
  if (choice) {
    if ("mode" in choice && choice.mode === "preset" && !realityPresets.includes(choice.serverName)) {
      const registered = (await realitySites()).find(site => site.serverName === choice.serverName && site.enabled);
      if (!registered) throw new TRPCError({ code: "BAD_REQUEST", message: "所选域名不在内置候选或已启用的站点中。" });
      coverSiteId = registered.id;
    }
    names = [choice.serverName];
  } else {
    for (let index = names.length - 1; index > 0; index--) {
      const other = randomInt(index + 1);
      [names[index], names[other]] = [names[other], names[index]];
    }
  }
  const checks = names.map(async serverName => {
    try {
      let resolved: string[];
      try {
        resolved = choice && "coverIP" in choice ? [choice.coverIP] : await resolve4(serverName);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        const detail = code && /^[A-Z0-9_]{1,20}$/.test(code) ? `（${code}）` : "";
        throw new Error(`IPv4 DNS 查询失败${detail}`);
      }
      const addresses = Array.from(new Set(resolved.filter(ip => ip !== ingress && publicProxyIPv4(ip)))).slice(0, 4);
      if (!addresses.length) {
        throw new Error(resolved.length ? "地址不可用（非公网 IPv4 或与入口相同）" : "没有 IPv4 A 记录");
      }
      const coverIP = await checkCover(addresses, serverName, verify);
      return { selected: { coverIP, serverName, coverSiteId, coverCheckedAt: Date.now() } };
    } catch (error) {
      return { failure: `${serverName} · ${error instanceof Error ? error.message : "探测失败"}` };
    }
  });
  const failures: string[] = [];
  // Start bounded probes together, then prefer the first successful site in
  // the shuffled order. Slower alternatives cannot delay a verified choice.
  for (const pending of checks) {
    const checked = await pending;
    if (checked.selected) return checked.selected;
    failures.push(checked.failure);
  }
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: `${choice ? "所选站点不可用" : "所有默认候选站点均不可用"}（${failures.join("；")}）。`,
  });
}
