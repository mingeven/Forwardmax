import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { HTTPS_PROXY_MAX_PER_HOST, httpsProxyHost, proxyPassword, proxyUsername } from "../shared/httpsProxy";
import { ENV } from "./env";
import { executeRaw, queryRaw } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";
import * as db from "./db";
import { isHostStatusOnline } from "./hostStatusNotifier";
import { publicProxyIPv4, tcpProxyStatus, tlsProxyStatus, verifyHttpsProxy } from "./httpsProxyProbe";
import { setBoundedMapValue } from "./boundedCache";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { ingestProxyTraffic, proxyTrafficCapability } from "./httpsProxyTraffic";
import { canUseProxyDomains, CloudflareDnsError, ensureProxyDns, removeProxyDns } from "./httpsProxyDomains";

export type ProxyActor = { id: number; role: string };
export type ProxyCredentials = { username: string; password: string };
export type ProxyNode = {
  resourceKey: string; userId: number; hostId: number; name: string; domain: string; port: number; publicIp: string;
  tcpStatus: string | null; tcpAt: number | null; tlsStatus: string | null; tlsAt: number | null;
  domesticProbeId: number | null; domesticProbeAssignedAt: number | null;
  platformDomainId: number | null; dnsRecordId: string | null; dnsState: string | null;
  dnsError: string | null; dnsRetryAt: number | null; dnsRetryCount: number;
  credential: string; environment: "production" | "staging"; state: "enabled" | "stopped" | "deleting";
  allowHttp: boolean | number; allowTls: boolean | number; revision: number; localPhase: string | null; lastError: string | null; challengeMethod: string | null;
  certificateExpiry: number | null; checkRevision: number | null; lastCheckedAt: number | null;
  checkError: string | null; egressIp: string | null; createdAt: number; updatedAt: number;
};

export const proxyKeySchema = z.string().regex(/^[0-9a-f]{32}$/);
const cipherKey = createHash("sha256").update("forwardmax-https-proxy-v1:").update(ENV.cookieSecret).digest();
export function sealProxyCredentials(resourceKey: string, credentials: ProxyCredentials) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey, iv);
  cipher.setAAD(Buffer.from(resourceKey, "hex"));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(credentials), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString("base64url")).join(".");
}
export function proxyCredentials(node: Pick<ProxyNode, "resourceKey" | "credential">): ProxyCredentials {
  try {
    const [iv, tag, encrypted] = node.credential.split(".").map(value => Buffer.from(value, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", cipherKey, iv);
    decipher.setAAD(Buffer.from(node.resourceKey, "hex"));
    decipher.setAuthTag(tag);
    return z.object({ username: proxyUsername, password: proxyPassword }).parse(
      JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8")));
  } catch {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "无法读取凭据，请核对主控数据和加密密钥备份。" });
  }
}

const capability = new Map<number, number>();
export function proxyAgentAvailable(hostId: number) {
  return Date.now() - (capability.get(hostId) ?? 0) < 35_000;
}

export function proxyHostIPv4(host: { ipv4?: string | null; ip?: string | null }) {
  const address = [host.ipv4, host.ip].find(value => !!value && publicProxyIPv4(value));
  return address ?? null;
}

export async function proxyHost(actor: ProxyActor, hostId: number) {
  const host = await db.getHostById(hostId);
  if (!host || (actor.role !== "admin" && Number(host.userId) !== actor.id && !await db.checkUserHostPermission(actor.id, hostId))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "无权在此主机上使用 HTTPS 代理。" });
  }
  return host;
}

async function optionalDnsRecord(read: () => Promise<string[]>) {
  try { return await read(); }
  catch (error) {
    if (["ENODATA", "ENOTFOUND"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

export async function proxyDNS(domain: string, publicIp: string, resolver = new Resolver({ timeout: 1800, tries: 2 })) {
  try {
    const servers = resolver.getServers().filter(server => isIP(server) === 4 || /^\d+(?:\.\d+){3}:\d+$/.test(server));
    if (!servers.length) throw new Error("IPv4 DNS unavailable");
    resolver.setServers(servers);
    const [a, aaaa] = await Promise.all([
      optionalDnsRecord(() => resolver.resolve4(domain + ".")),
      optionalDnsRecord(() => resolver.resolve6(domain + ".")),
    ]);
    const error = !a.length ? "dns_a_missing" : a.some(ip => ip !== publicIp) ? "dns_a_mismatch" : aaaa.length ? "dns_aaaa" : null;
    return { a, aaaa, error };
  } catch { return { a: [], aaaa: [], error: "dns_lookup" }; }
}

const checkSchema = z.object({
  id: proxyKeySchema, method: z.enum(["http-01", "tls-alpn-01"]).optional(),
  error: z.enum(["listener_unavailable", "acme_ports_unavailable"]).optional(),
});
type Check = z.infer<typeof checkSchema>;
const pendingChecks = new Map<number, { id: string; port: number; allowHttp: boolean; allowTls: boolean; finish: (reply: Check | null) => void }>();

async function checkAgentPort(hostId: number, port: number, allowHttp: boolean, allowTls: boolean): Promise<Check | null> {
  if (pendingChecks.has(hostId)) throw new TRPCError({ code: "CONFLICT", message: "该主机已有配置检测，请稍后重试。" });
  if (pendingChecks.size >= 64) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "配置检测繁忙，请稍后重试。" });
  const id = randomBytes(16).toString("hex");
  return new Promise(resolve => {
    const finish = (reply: Check | null) => {
      clearTimeout(timer);
      pendingChecks.delete(hostId);
      resolve(reply);
    };
    const timer = setTimeout(() => finish(null), 12_000);
    pendingChecks.set(hostId, { id, port, allowHttp, allowTls, finish });
  });
}

export async function proxyPreflight(actor: ProxyActor, input: z.infer<typeof httpsProxyHost>, holdPort = false) {
  const host = await proxyHost(actor, input.hostId);
  const publicIp = proxyHostIPv4(host);
  if (!publicIp || !isHostStatusOnline(host) || !proxyAgentAvailable(input.hostId)) {
    return { error: "agent_unavailable", phase: "host", publicIp, a: [] as string[], aaaa: [] as string[], method: null, allowHttp: false, allowTls: false };
  }
  const dns = await proxyDNS(input.domain, publicIp);
  const result = { publicIp, a: dns.a, aaaa: dns.aaaa, method: null as string | null, allowHttp: false, allowTls: false };
  if (dns.error) return { ...result, phase: "dns", error: dns.error };
  if (!holdPort && await db.isPortUsedOnHost(input.hostId, input.port, undefined, "tcp")) {
    return { ...result, phase: "port", error: "proxy_port_reserved" };
  }
  const [allowHttp, allowTls] = await Promise.all([
    input.port === 80 ? false : db.isPortUsedOnHost(input.hostId, 80, undefined, "tcp").then(used => !used),
    input.port === 443 ? true : db.isPortUsedOnHost(input.hostId, 443, undefined, "tcp").then(used => !used),
  ]);
  if (!allowHttp && !allowTls) return { ...result, phase: "port", error: "acme_ports_unavailable" };
  const check = await checkAgentPort(input.hostId, input.port, allowHttp, allowTls);
  if (!check || check.error || !check.method) {
    return { ...result, phase: "port", error: check?.error ?? "agent_unavailable" };
  }
  return { ...result, phase: "port", error: null, method: check.method, allowHttp, allowTls };
}

export function proxyRows(where = "", args: unknown[] = []) {
  return queryRaw<ProxyNode>(`SELECT * FROM ${q("https_proxies")} ${where}`, args);
}
export async function ownedProxy(actor: ProxyActor, id: string) {
  const [node] = await proxyRows(`WHERE ${q("resourceKey")} = ?`, [id]);
  if (!node || (actor.role !== "admin" && Number(node.userId) !== actor.id)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "代理节点不存在。" });
  }
  return node;
}

export function scheduleProxyDns(id: string, retry = false) {
  return withKeyedTaskLock(`https-proxy:${id}`, async () => {
    const [node] = await proxyRows(`WHERE ${q("resourceKey")}=?`, [id]);
    if (!node?.platformDomainId) return;
    const now = Math.floor(Date.now() / 1000);
    const cleanup = node.state === "deleting" && node.localPhase === "deleted";
    const waiting = node.state === "enabled" && node.dnsState === "pending";
    if (!cleanup && !waiting) return;
    if (!retry && (node.dnsRetryAt === null || Number(node.dnsRetryAt) > now)) return;
    try {
      if (cleanup) {
        await removeProxyDns(node);
        await executeRaw(`DELETE FROM ${q("https_proxies")} WHERE ${q("resourceKey")}=? AND ${q("state")}=?`, [id, "deleting"]);
        console.info(`[HttpsProxyDns] removed resource=${id}`);
      } else {
        const current = await db.getHostById(Number(node.hostId));
        if (!current || proxyHostIPv4(current) !== node.publicIp) throw new CloudflareDnsError("dns_a_mismatch");
        const owner = await db.getUserById(Number(node.userId));
        if (!owner || owner.accountEnabled === false) throw new CloudflareDnsError("platform_domain_unauthorized");
        if (!node.dnsRecordId) {
          if (!await canUseProxyDomains(owner)) throw new CloudflareDnsError("platform_domain_unauthorized");
          // DNS Only provisioning happens only on a durable, globally reserved proxy row.
          const record = await ensureProxyDns(node);
          await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("dnsRecordId")}=? WHERE ${q("resourceKey")}=?`, [record, id]);
        } else if (retry) {
          await ensureProxyDns(node);
        }
        const result = await proxyPreflight(owner, {
          hostId: Number(node.hostId), domain: node.domain, port: Number(node.port),
        }, true).catch(error => {
          if (error instanceof TRPCError && (error.code === "CONFLICT" || error.code === "TOO_MANY_REQUESTS")) {
            throw new CloudflareDnsError("proxy_preflight_busy");
          }
          throw error;
        });
        if (result.error || !result.method) throw new CloudflareDnsError(result.error ?? "agent_unavailable");
        await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("dnsState")}=?, ${q("dnsError")}=NULL, ${q("dnsRetryAt")}=NULL, ${q("dnsRetryCount")}=0,
          ${q("localPhase")}=NULL, ${q("challengeMethod")}=?, ${q("allowHttp")}=?, ${q("allowTls")}=? WHERE ${q("resourceKey")}=?`,
          ["ready", result.method, result.allowHttp, result.allowTls, id]);
      }
      invalidateProxyHosts();
    } catch (error) {
      const code = error instanceof CloudflareDnsError ? error.code : "dns_provision_failed";
      if (node.dnsError !== code) console.warn(`[HttpsProxyDns] resource=${id} cleanup=${cleanup} status=${code}`);
      const automatic = ["dns_a_missing", "dns_a_mismatch", "dns_lookup", "agent_unavailable", "cloudflare_unreachable", "proxy_preflight_busy"].includes(code);
      const attempt = retry ? 1 : Number(node.dnsRetryCount) + 1;
      const next = automatic && attempt < 8 ? now + Math.min(900, 60 * 2 ** (attempt - 1)) : null;
      await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("dnsError")}=?, ${q("dnsRetryAt")}=?, ${q("dnsRetryCount")}=? WHERE ${q("resourceKey")}=?`,
        [code, next, attempt, id]);
    }
  });
}

export async function runProxyDomainMaintenance() {
  const rows = await proxyRows(`WHERE ${q("platformDomainId")} IS NOT NULL AND ${q("dnsRetryAt")} <= ?
    AND ((${q("state")}=? AND ${q("dnsState")} = ?) OR (${q("state")}=? AND ${q("localPhase")}=?))
    ORDER BY ${q("dnsRetryAt")} LIMIT 4`, [Math.floor(Date.now() / 1000), "enabled", "pending", "deleting", "deleted"]);
  await Promise.all(rows.map(node => scheduleProxyDns(node.resourceKey)));
}

let configuredHosts: { expires: number; ids: Set<number> } | undefined;
let loadingHosts: Promise<Set<number>> | undefined;
export function invalidateProxyHosts() { configuredHosts = undefined; }

async function proxyHostIds() {
  if (configuredHosts && configuredHosts.expires > Date.now()) return configuredHosts.ids;
  if (!loadingHosts) {
    loadingHosts = queryRaw<{ hostId: number }>(`SELECT DISTINCT ${q("hostId")} FROM ${q("https_proxies")}`)
      .then(rows => {
        const ids = new Set(rows.map(row => Number(row.hostId)));
        configuredHosts = { expires: Date.now() + 3000, ids };
        return ids;
      }).finally(() => { loadingHosts = undefined; });
  }
  return loadingHosts;
}

const checking = new Map<string, Promise<{ ip: string | null; error: string | null }>>();
const connectivityChecks = new Map<string, Promise<{ tcp: string; tls: string | null }>>();
const fullCheckIntervalMs = 60 * 60 * 1000;
const tcpFreshnessMs = 620_000;
const tlsFreshnessMs = 3_900_000;

export function proxyVerificationDue(node: Pick<ProxyNode, "environment" | "localPhase" | "lastCheckedAt">, now = Date.now()) {
  return node.environment === "production" && node.localPhase === "listening" &&
    now - Number(node.lastCheckedAt) >= fullCheckIntervalMs;
}

export function proxyVerificationCurrent(node: Pick<ProxyNode, "environment" | "localPhase" | "lastCheckedAt" |
  "certificateExpiry" | "checkRevision" | "revision" | "egressIp" | "checkError" | "tcpAt" | "tcpStatus" | "tlsAt" | "tlsStatus">, now = Date.now()) {
  const freshTcpFailure = node.tcpStatus && node.tcpStatus !== "ok" && now - Number(node.tcpAt) * 1000 <= tcpFreshnessMs;
  const freshTlsFailure = ["invalid", "unreachable"].includes(node.tlsStatus ?? "") && now - Number(node.tlsAt) * 1000 <= tlsFreshnessMs;
  return node.environment === "production" && node.localPhase === "listening" &&
    Number(node.checkRevision) === Number(node.revision) && !!node.egressIp && !node.checkError &&
    Number(node.certificateExpiry) * 1000 > now && now - Number(node.lastCheckedAt) <= 2 * fullCheckIntervalMs &&
    !freshTcpFailure && !freshTlsFailure;
}
export function checkProxyConnectivity(node: ProxyNode, verifyTls: boolean): Promise<{ tcp: string; tls: string | null }> {
  const key = `${node.resourceKey}:${node.revision}`;
  const pending = connectivityChecks.get(key);
  if (pending) {
    return verifyTls ? pending.then(result => result.tcp === "ok" && result.tls === null
      ? checkProxyConnectivity(node, true) : result) : pending;
  }
  if (connectivityChecks.size >= 16) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "连通性检测繁忙，请稍后重试。" });
  const work = (async () => {
    const dns = await proxyDNS(node.domain, node.publicIp);
    const tcp = dns.error ? "dns_error" : await tcpProxyStatus(node.publicIp, Number(node.port));
    const tls = tcp === "ok" && verifyTls ? await tlsProxyStatus(node) : null;
    const now = Math.floor(Date.now() / 1000);
    await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("tcpStatus")}=?, ${q("tcpAt")}=?,
      ${q("tlsStatus")}=COALESCE(?, ${q("tlsStatus")}), ${q("tlsAt")}=COALESCE(?, ${q("tlsAt")})
      WHERE ${q("resourceKey")}=? AND ${q("revision")}=? AND ${q("state")}=?`,
      [tcp, now, tls, tls ? now : null, node.resourceKey, node.revision, "enabled"]);
    return { tcp, tls };
  })().finally(() => connectivityChecks.delete(key));
  connectivityChecks.set(key, work);
  return work;
}

export async function runProxyConnectivityChecks() {
  const now = Math.floor(Date.now() / 1000);
  const online = [...capability.keys()].filter(id => proxyAgentAvailable(id));
  if (!online.length) return;
  const rows = [];
  for (let offset = 0; offset < online.length; offset += 400) {
    const scoped = online.slice(offset, offset + 400);
    rows.push(...await proxyRows(`WHERE ${q("state")}=? AND ${q("localPhase")} IN ('listening','certificate','failed')
      AND ${q("hostId")} IN (${scoped.map(() => "?").join(",")})
      AND (${q("tcpAt")} IS NULL OR ${q("tcpAt")} <= ?) ORDER BY COALESCE(${q("tcpAt")},0) LIMIT 12`,
      ["enabled", ...scoped, now - 300]));
  }
  rows.sort((a, b) => Number(a.tcpAt) - Number(b.tcpAt));
  await Promise.allSettled(rows.slice(0, 12).map(async node => {
    const tls = now - Number(node.tlsAt) >= 1800;
    const status = await checkProxyConnectivity(node, tls);
    if (status.tcp === "ok" && status.tls !== "invalid" && status.tls !== "unreachable" &&
        proxyVerificationDue(node)) await checkProxy(node);
  }));
}

export function checkProxy(node: ProxyNode) {
  const key = node.resourceKey + ":" + node.revision;
  const existing = checking.get(key);
  if (existing) return existing;
  if (checking.size >= 12) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "代理检测繁忙，请稍后重试。" });
  const pending = (async () => {
    // Fail closed if the A record moved since the node was deployed.
    let ip: string | null = null;
    let error: string | null = node.environment === "staging" ? "staging" : null;
    if (!error) {
      const dns = await proxyDNS(node.domain, node.publicIp);
      error = dns.error;
    }
    if (!error) {
      try { ip = await verifyHttpsProxy(node, proxyCredentials(node)); }
      catch { error = "probe_failed"; }
    }
    await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("checkRevision")}= ?, ${q("egressIp")}= ?,
      ${q("checkError")}= ?, ${q("lastCheckedAt")}= ? WHERE ${q("resourceKey")}= ? AND ${q("revision")}= ? AND ${q("state")}= ?`,
    [node.revision, ip, error, Date.now(), node.resourceKey, node.revision, "enabled"]);
    return { ip, error };
  })().finally(() => { checking.delete(key); });
  checking.set(key, pending);
  return pending;
}

const reportSchema = z.object({
  id: proxyKeySchema, revision: z.number().int().positive(),
  phase: z.enum(["config", "certificate", "listening", "failed", "stopped", "deleted"]),
  error: z.enum(["listener_unavailable", "acme_ports_unavailable", "acme_failed", "acme_retry_pending",
    "state_write_failed", "invalid_config", "service_exited"]).optional(),
  method: z.enum(["http-01", "tls-alpn-01"]).optional(), expiresAt: z.number().int().min(1).max(4_102_444_800).optional(),
});

export async function proxyAgentPresence(hostId: number, body: any) {
  if (body?.httpsProxyVersion !== 1) return undefined;
  setBoundedMapValue(capability, hostId, Date.now(), 10_000);
  proxyTrafficCapability(hostId, body.httpsProxyTrafficVersion === 1);
  const pending = pendingChecks.get(hostId);
  const reply = checkSchema.safeParse(body.httpsProxyCheck);
  if (pending && reply.success && reply.data.id === pending.id) pending.finish(reply.data);
  const remaining = pendingChecks.get(hostId);
  const check = remaining ? { id: remaining.id, port: remaining.port, allowHttp: remaining.allowHttp, allowTls: remaining.allowTls } : undefined;
  if (!(await proxyHostIds()).has(hostId)) return check ? { check, changes: [] } : undefined;

  const parsed = z.array(reportSchema).max(2 * HTTPS_PROXY_MAX_PER_HOST).safeParse(body.httpsProxyReports ?? []);
  const reports = new Map(parsed.success ? parsed.data.map(report => [report.id, report]) : []);
  const rows = await proxyRows(`WHERE ${q("hostId")} = ? ORDER BY ${q("id")} LIMIT ${HTTPS_PROXY_MAX_PER_HOST}`, [hostId]);
  if (body.httpsProxyTrafficVersion === 1 && body.httpsProxyTraffic !== undefined) {
    await ingestProxyTraffic(new Set(rows.map(row => row.resourceKey)), body.httpsProxyTraffic).catch(() => {});
  }
  const changes = [];
  for (const row of rows) {
    if (row.localPhase === "deleted" || (row.platformDomainId && row.dnsState !== "ready" && row.state !== "deleting")) continue;
    const report = reports.get(row.resourceKey);
    if (!report || report.revision !== Number(row.revision) || report.error === "state_write_failed") {
      if (row.state === "deleting") {
        changes.push({ id: row.resourceKey, revision: Number(row.revision), state: row.state });
      } else {
        try {
          const { username, password } = proxyCredentials(row);
          changes.push({ id: row.resourceKey, revision: Number(row.revision), state: row.state,
            domain: row.domain, port: row.port, publicIp: row.publicIp, environment: row.environment, allowHttp: !!row.allowHttp, allowTls: !!row.allowTls,
            authDigest: createHash("sha256").update(`${username}:${password}`, "utf8").digest("hex") });
        } catch {
          // A failed key restore must never send an empty authentication config.
          if (row.lastError !== "invalid_config") await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("localPhase")}=?, ${q("lastError")}=? WHERE ${q("resourceKey")}=? AND ${q("revision")}=?`,
            ["failed", "invalid_config", row.resourceKey, row.revision]);
        }
      }
      continue;
    }
    if (row.state === "deleting" && report.phase === "deleted") {
      if (row.platformDomainId) {
        await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("localPhase")}=?, ${q("dnsRetryAt")}=? WHERE ${q("resourceKey")}=? AND ${q("revision")}=? `,
          ["deleted", Math.floor(Date.now() / 1000), row.resourceKey, row.revision]);
      } else {
        await executeRaw(`DELETE FROM ${q("https_proxies")} WHERE ${q("resourceKey")} = ? AND ${q("revision")} = ?`, [row.resourceKey, row.revision]);
        invalidateProxyHosts();
      }
      continue;
    }
    const expiry = report.expiresAt ?? null;
    const method = report.method ?? row.challengeMethod;
    if (row.localPhase !== report.phase || row.lastError !== (report.error ?? null) ||
        Number(row.certificateExpiry) !== Number(expiry) || row.challengeMethod !== method) {
      await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("localPhase")}=?, ${q("lastError")}=?, ${q("certificateExpiry")}=?, ${q("challengeMethod")}=? WHERE ${q("resourceKey")}=? AND ${q("revision")}=?`,
        [report.phase, report.error ?? null, expiry, method, row.resourceKey, row.revision]);
    }
    if (row.state === "enabled" && report.phase === "listening" && expiry && Number(row.checkRevision) !== Number(row.revision) && checking.size < 12) {
      void checkProxy(row).catch(() => {});
    }
  }
  return { changes, check };
}
