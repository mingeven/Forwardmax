import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { httpsProxyDomain } from "../shared/httpsProxy";
import { ENV } from "./env";
import { executeRaw, insertAndGetId, queryRaw } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";
import { cloudflareRecordsUrl, cloudflareZoneUrl, requestCloudflare } from "./cloudflareDns";
import { isPlatformAdministrator } from "./platformAdministrator";
import type { ProxyActor, ProxyNode } from "./httpsProxyService";

const idSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const proxyDomainPrefix = z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, "使用一段子域名前缀，例如 poland01");
export const proxyDomainInput = z.object({
  id: z.number().int().positive().optional(),
  domain: httpsProxyDomain,
  zoneId: idSchema,
  token: z.string().trim().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/).optional(),
  enabled: z.boolean(),
});
type PlatformDomain = { id: number; domain: string; zoneId: string; credential: string; enabled: boolean | number };
const table = q("https_proxy_domains");
const grants = q("https_proxy_domain_grants");
const key = createHash("sha256").update("forwardmax-platform-dns-v1:").update(ENV.cookieSecret).digest();

function seal(domain: string, zoneId: string, token: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${domain}:${zoneId}`));
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}

function unseal(group: PlatformDomain) {
  try {
    const [iv, tag, encrypted] = group.credential.split(".").map(part => Buffer.from(part, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`${group.domain}:${group.zoneId}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch { throw new CloudflareDnsError("cloudflare_token"); }
}

export class CloudflareDnsError extends Error {
  constructor(readonly code: string, readonly nameOccupied = false) { super(code); }
}

export async function canUseProxyDomains(actor: ProxyActor) {
  return actor.role === "admin" && (await isPlatformAdministrator(actor) ||
    (await queryRaw(`SELECT ${q("id")} FROM ${grants} WHERE ${q("userId")}=?`, [actor.id])).length > 0);
}

export function domainGrantIds() {
  return queryRaw<{ userId: number }>(`SELECT ${q("userId")} FROM ${grants}`);
}

export async function setDomainGrant(userId: number, allowed: boolean) {
  if (!allowed) await executeRaw(`DELETE FROM ${grants} WHERE ${q("userId")}=?`, [userId]);
  else if (!(await domainGrantIds()).some(grant => Number(grant.userId) === userId)) {
    await executeRaw(`INSERT INTO ${grants} (${q("userId")}) VALUES (?)`, [userId]);
  }
}

export async function platformDomains(id?: number) {
  return queryRaw<PlatformDomain>(`SELECT * FROM ${table} ${id ? `WHERE ${q("id")}=?` : `ORDER BY ${q("domain")}`}`, id ? [id] : []);
}

export async function resolvePlatformProxyDomain(actor: ProxyActor, id: number, prefix: string) {
  if (!await canUseProxyDomains(actor)) throw new TRPCError({ code: "FORBIDDEN", message: "没有平台公共域名使用权限。" });
  const [group] = await platformDomains(id);
  if (!group?.enabled) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "平台公共域名未启用。" });
  return httpsProxyDomain.parse(`${proxyDomainPrefix.parse(prefix)}.${group.domain}`);
}

type CloudResult<T> = { success?: boolean; result: T; result_info?: { total_pages?: number }; errors?: Array<{ code: number }> };
async function cloud<T>(token: string, url: string, method = "GET", payload?: Record<string, unknown>) {
  let response: Response;
  let data: CloudResult<T>;
  try {
    response = await requestCloudflare(url, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    data = await response.json();
  } catch { throw new CloudflareDnsError("cloudflare_unreachable"); }
  if (response.status === 404 && data.errors?.some(error => error.code === 81044)) return null;
  if ([401, 403].includes(response.status)) throw new CloudflareDnsError("cloudflare_token");
  if (!response.ok || !data.success) throw new CloudflareDnsError("cloudflare_rejected");
  return data;
}

function withinZone(name: string, zone: string) {
  return name === zone || name.endsWith("." + zone);
}

export async function testPlatformDomain(group: Pick<PlatformDomain, "domain" | "zoneId">, token: string) {
  const zone = await cloud<{ id: string; name: string; status: string }>(token, cloudflareZoneUrl(group.zoneId));
  if (!zone || zone.result.id !== group.zoneId || zone.result.status !== "active" || !withinZone(group.domain, zone.result.name.toLowerCase())) {
    throw new CloudflareDnsError("cloudflare_zone");
  }
  await cloud(token, cloudflareRecordsUrl(group.zoneId) + "?per_page=1");
}

export async function savePlatformDomain(input: z.infer<typeof proxyDomainInput>) {
  const [existing] = input.id ? await platformDomains(input.id) : [];
  if (input.id && (!existing || input.domain !== existing.domain || input.zoneId !== existing.zoneId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "已保存的域名和 Zone 不可改写。可停用并添加新域名。" });
  }
  if (!existing && (await platformDomains()).some(row => row.domain === input.domain)) {
    throw new TRPCError({ code: "CONFLICT", message: "该公共域名已存在。" });
  }
  const token = input.token ?? (existing && (input.enabled ? unseal(existing) : undefined));
  if (!existing && !token) throw new TRPCError({ code: "BAD_REQUEST", message: "请提供 Cloudflare API Token。" });
  if (token && (input.enabled || input.token)) await testPlatformDomain(input, token);
  const credential = input.token ? seal(input.domain, input.zoneId, input.token) : existing!.credential;
  if (existing) {
    await executeRaw(`UPDATE ${table} SET ${q("credential")}=?, ${q("enabled")}=? WHERE ${q("id")}=?`, [credential, input.enabled, input.id]);
    return input.id;
  }
  return insertAndGetId("https_proxy_domains", { domain: input.domain, zoneId: input.zoneId, credential, enabled: input.enabled });
}

export async function testSavedPlatformDomain(id: number) {
  const [group] = await platformDomains(id);
  if (!group) throw new TRPCError({ code: "NOT_FOUND", message: "未找到公共域名。" });
  await testPlatformDomain(group, unseal(group));
}

type DnsRecord = { id: string; name: string; type: string; content: string; proxied: boolean; comment?: string };
type DNSOwner = Pick<ProxyNode, "resourceKey" | "domain" | "publicIp" | "platformDomainId" | "dnsRecordId"> & {
  dnsOwner?: "hysteria";
};
const marker = (node: DNSOwner) => `forwardmax-${node.dnsOwner === "hysteria" ? "hysteria" : "https-proxy"}:${node.resourceKey}`;
function matches(node: DNSOwner, record: DnsRecord) {
  return idSchema.safeParse(record.id).success && record.name === node.domain &&
    record.type === "A" && record.content === node.publicIp && record.proxied === false && record.comment === marker(node);
}

async function domainRecords(node: DNSOwner, group: PlatformDomain, token: string) {
  if (!node.domain.endsWith("." + group.domain) || node.domain.slice(0, -group.domain.length - 1).includes(".")) {
    throw new CloudflareDnsError("cloudflare_zone");
  }
  const result = await cloud<DnsRecord[]>(token, cloudflareRecordsUrl(group.zoneId) +
    "?" + new URLSearchParams({ "name.exact": node.domain, per_page: "100" }));
  if (!result || !Array.isArray(result.result) || Number(result.result_info?.total_pages ?? 1) > 1) {
    throw new CloudflareDnsError("cloudflare_conflict");
  }
  return result.result.filter(record => record.name === node.domain);
}

export async function ensureProxyDns(node: DNSOwner) {
  const [group] = await platformDomains(Number(node.platformDomainId));
  if (!group?.enabled) throw new CloudflareDnsError("platform_domain_disabled");
  const token = unseal(group);
  const records = await domainRecords(node, group, token);
  if (records.length) {
    if (records.length === 1 && matches(node, records[0]) && (!node.dnsRecordId || node.dnsRecordId === records[0].id)) return records[0].id;
    throw new CloudflareDnsError("cloudflare_conflict", true);
  }
  // A vanished previously-owned record is an external change; never replace it implicitly.
  if (node.dnsRecordId) throw new CloudflareDnsError("cloudflare_conflict");
  const created = await cloud<DnsRecord>(token, cloudflareRecordsUrl(group.zoneId), "POST", {
    type: "A", name: node.domain, content: node.publicIp, proxied: false, ttl: 60, comment: marker(node),
  });
  if (!created || !matches(node, created.result)) throw new CloudflareDnsError("cloudflare_conflict");
  return created.result.id;
}

export async function removeProxyDns(node: DNSOwner) {
  const [group] = await platformDomains(Number(node.platformDomainId));
  if (!group) throw new CloudflareDnsError("cloudflare_zone");
  const token = unseal(group);
  const records = await domainRecords(node, group, token);
  const owned = records.filter(record => record.id === node.dnsRecordId || record.comment === marker(node));
  if (!owned.length) return;
  if (owned.length !== 1 || !matches(node, owned[0]) || (node.dnsRecordId && node.dnsRecordId !== owned[0].id)) {
    throw new CloudflareDnsError("cloudflare_conflict");
  }
  if (!node.dnsRecordId && node.dnsOwner !== "hysteria") {
    await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("dnsRecordId")}=? WHERE ${q("resourceKey")}=?`, [owned[0].id, node.resourceKey]);
  }
  await cloud(token, `${cloudflareRecordsUrl(group.zoneId)}/${owned[0].id}`, "DELETE");
}
