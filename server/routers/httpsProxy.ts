import { resources as encryptedResources } from "../realityService";
import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { isPlatformAdministrator, requirePlatformAdministrator } from "../platformAdministrator";
import { canUseProxyDomains, CloudflareDnsError, domainGrantIds, platformDomains, proxyDomainInput, proxyDomainPrefix,
  resolvePlatformProxyDomain, savePlatformDomain, setDomainGrant, testSavedPlatformDomain } from "../httpsProxyDomains";
import { z } from "zod";
import { HTTPS_PROXY_MAX_PER_HOST, HTTPS_PROXY_MIN_AGENT, httpsProxyHost, httpsProxyName, proxyErrors, proxyPassword, proxyUsername } from "../../shared/httpsProxy";
import { protectedProcedure, router } from "../_core/trpc";
import type { Host, User } from "../../drizzle/schema";
import * as db from "../db";
import { executeRaw } from "../dbRuntime";
import { quoteIdentifier as q } from "../dbCompat";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { setBoundedMapValue } from "../boundedCache";
import { requestHostTcping } from "../agentEvents";
import { appliesToProxy, proxyDomesticViews, type ProbeService } from "../httpsProxyDomestic";
import { proxyTrafficRows, summarizeProxyTraffic } from "../httpsProxyTraffic";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { reserveSpecificHostPort } from "../portReservations";
import {
  checkProxy, checkProxyConnectivity, invalidateProxyHosts, ownedProxy, proxyAgentAvailable, proxyCredentials, proxyHost, proxyHostIPv4,
  proxyKeySchema, proxyPreflight, proxyRows, proxyVerificationCurrent, scheduleProxyDns, sealProxyCredentials,
} from "../httpsProxyService";

const httpsProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!ctx.req.secure) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请通过 HTTPS 打开面板后执行此操作。" });
  if (ctx.impersonation) throw new TRPCError({ code: "FORBIDDEN", message: "代管会话不能操作代理凭据或服务。" });
  return next();
});
const manualChecks = new Map<string, number>();
const idInput = z.object({ id: proxyKeySchema });
const credentialInput = { username: proxyUsername.optional(), password: proxyPassword.optional() };

function assertPreflight(result: Awaited<ReturnType<typeof proxyPreflight>>) {
  if (result.error || !result.publicIp) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: proxyErrors[result.error ?? "agent_unavailable"] });
  }
  return result.publicIp;
}

const publicCreationFields = z.object({
  platformDomainId: z.number().int().positive(),
  prefix: proxyDomainPrefix,
  hostId: httpsProxyHost.shape.hostId,
  port: httpsProxyHost.shape.port,
});
const createInput = z.union([
  publicCreationFields.extend({ name: httpsProxyName, ...credentialInput }),
  httpsProxyHost.extend({ name: httpsProxyName, ...credentialInput }),
]);
async function safeCloudflare<T>(work: () => Promise<T>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof CloudflareDnsError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: proxyErrors[error.code] });
    throw error;
  }
}

export const httpsProxyRouter = router({
  publicDomains: protectedProcedure.query(async ({ ctx }) => {
    const canManage = !ctx.impersonation && await isPlatformAdministrator(ctx.user);
    const canUse = !ctx.impersonation && await canUseProxyDomains(ctx.user);
    const domains = canUse ? (await platformDomains()).filter(row => canManage || row.enabled)
      .map(row => ({ id: Number(row.id), domain: row.domain, enabled: !!row.enabled, ...(canManage ? { zoneId: row.zoneId } : {}) })) : [];
    const granted = canManage ? new Set((await domainGrantIds()).map(grant => Number(grant.userId))) : new Set<number>();
    const administrators = canManage ? (await db.getAllUsers() as User[]).filter(user => user.role === "admin" && Number(user.id) !== ctx.user.id)
      .map(user => ({ id: Number(user.id), name: user.name || user.username, allowed: granted.has(Number(user.id)) })) : [];
    return { canManage, canUse, domains, administrators };
  }),
  savePublicDomain: httpsProcedure.input(proxyDomainInput).mutation(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    return withKeyedTaskLock("https-proxy-public-domains", () => safeCloudflare(() => savePlatformDomain(input)));
  }),
  testPublicDomain: httpsProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    await safeCloudflare(() => testSavedPlatformDomain(input.id));
    return { ok: true };
  }),
  grantPublicDomain: httpsProcedure.input(z.object({ userId: z.number().int().positive(), allowed: z.boolean() })).mutation(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    const user = await db.getUserById(input.userId);
    if (!user || user.role !== "admin" || Number(user.id) === ctx.user.id) throw new TRPCError({ code: "BAD_REQUEST", message: "仅可授权其他管理员。" });
    await withKeyedTaskLock("https-proxy-public-domains", () => setDomainGrant(input.userId, input.allowed));
    return { ok: true };
  }),
  retryPublicDomain: httpsProcedure.input(idInput).mutation(async ({ ctx, input }) => {
    const node = await ownedProxy(ctx.user, input.id);
    if (!node.platformDomainId) throw new TRPCError({ code: "BAD_REQUEST" });
    if (node.state !== "deleting" && !await canUseProxyDomains(ctx.user)) throw new TRPCError({ code: "FORBIDDEN", message: "没有平台公共域名使用权限。" });
    await scheduleProxyDns(input.id, true);
    return { ok: true };
  }),
  domesticOptions: protectedProcedure.input(idInput).query(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    const target = await ownedProxy(ctx.user, input.id);
    const [services, hosts] = await Promise.all([db.getHostProbeServices() as Promise<ProbeService[]>, db.getHosts() as Promise<Host[]>]);
    const names = new Map(hosts.map(host => [Number(host.id), host.name]));
    return services.filter(service => appliesToProxy(service, target) && names.has(Number(service.hostIds[0]))).map(service => ({
      id: service.id, name: service.name, observer: names.get(Number(service.hostIds[0])),
    }));
  }),
  assignDomesticProbe: httpsProcedure.input(idInput.extend({ serviceId: z.number().int().positive().nullable() })).mutation(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    const node = await ownedProxy(ctx.user, input.id);
    if (input.serviceId) {
      const service = await db.getHostProbeServiceById(input.serviceId);
      if (!service || !appliesToProxy(service, node) || !await db.getHostById(Number(service.hostIds[0]))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "请选择与此代理 IPv4 及端口完全一致、仅指定一台国内观测主机的 TCP 探测。" });
      }
    }
    await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("domesticProbeId")}=?, ${q("domesticProbeAssignedAt")}=? WHERE ${q("resourceKey")}=?`,
      [input.serviceId, Math.floor(Date.now() / 1000), input.id]);
    return { ok: true };
  }),
  hosts: protectedProcedure.query(async ({ ctx }) => {
    const permissions = ctx.user.role === "admin" ? undefined : await db.getUserEffectiveAllowedHostIds(ctx.user.id);
    const hosts: Host[] = await db.getHosts(permissions ? ctx.user.id : undefined, permissions);
    return hosts.filter(host => isHostStatusOnline(host) && proxyHostIPv4(host)).map(host => ({
      id: Number(host.id), name: host.name, ipv4: proxyHostIPv4(host)!,
      ready: proxyAgentAvailable(Number(host.id)), minimumAgent: HTTPS_PROXY_MIN_AGENT,
    }));
  }),
  list: protectedProcedure.query(async ({ ctx }) => {
    const all = ctx.user.role === "admin";
    const [nodes, hosts] = await Promise.all([
      proxyRows(all ? "ORDER BY id DESC" : `WHERE ${q("userId")}= ? ORDER BY id DESC`, all ? [] : [ctx.user.id]),
      db.getHosts() as Promise<Host[]>,
    ]);
    const byHost = new Map(hosts.map(host => [Number(host.id), host]));
    const [traffic, domestic] = await Promise.all([proxyTrafficRows(nodes.map(node => node.resourceKey)), proxyDomesticViews(nodes, byHost)]);
    const trafficByNode = new Map<string, typeof traffic>();
    for (const row of traffic) {
      const list = trafficByNode.get(row.resourceKey) ?? [];
      list.push(row);
      trafficByNode.set(row.resourceKey, list);
    }
    const now = Date.now();
    return nodes.map(node => {
      const verified = proxyVerificationCurrent(node, now);
      const online = proxyAgentAvailable(Number(node.hostId));
      return {
        id: node.resourceKey, name: node.name, hostId: Number(node.hostId), hostName: byHost.get(Number(node.hostId))?.name ?? null,
        domain: node.domain, port: Number(node.port), publicIp: node.publicIp, environment: node.environment,
        desired: node.state, phase: !online ? "offline" :
          verified && node.state === "enabled" ? "running" : node.localPhase ?? "queued",
        domainMode: node.platformDomainId ? "platform" as const : "custom" as const,
        dnsState: node.dnsState, dnsError: node.dnsError, dnsCleanup: node.state === "deleting" && node.localPhase === "deleted",
        traffic: summarizeProxyTraffic(trafficByNode.get(node.resourceKey) ?? [], Number(node.hostId), online, now),
        tcp: { status: !online ? "observer_offline" : node.state === "enabled" && now - Number(node.tcpAt) * 1000 <= 620_000 ? node.tcpStatus : "unchecked",
          at: node.tcpAt ? Number(node.tcpAt) : null },
        tls: { status: online && node.state === "enabled" && now - Number(node.tlsAt) * 1000 <= 3_900_000 ? node.tlsStatus : "unchecked",
          at: node.tlsAt ? Number(node.tlsAt) : null },
        domestic: domestic.get(node.resourceKey) ?? { status: "unavailable", observer: null, at: null },
        domesticProbeId: node.domesticProbeId ? Number(node.domesticProbeId) : null,
        agentOnline: online, canReveal: Number(node.userId) === ctx.user.id,
        certificateExpiry: node.certificateExpiry ? Number(node.certificateExpiry) : null,
        challengeMethod: node.challengeMethod, error: node.lastError, checkError: node.checkError,
        lastCheckedAt: node.lastCheckedAt ? Number(node.lastCheckedAt) : null, egressIp: verified && online ? node.egressIp : null,
      };
    });
  }),
  preflight: httpsProcedure.input(httpsProxyHost).mutation(({ ctx, input }) => proxyPreflight(ctx.user, input)),
  create: httpsProcedure.input(createInput).mutation(async ({ ctx, input }) => {
    const isPublic = "platformDomainId" in input;
    return withKeyedTaskLock(`https-proxy-host:${input.hostId}`, async () => {
      const host = await proxyHost(ctx.user, input.hostId);
      const hostRows = await proxyRows(`WHERE ${q("hostId")}= ?`, [input.hostId]);
      if (hostRows.length >= HTTPS_PROXY_MAX_PER_HOST) {
        throw new TRPCError({ code: "CONFLICT", message: "该主机的 HTTPS 代理数量已达上限。" });
      }
      const domain = isPublic
        ? await resolvePlatformProxyDomain(ctx.user, input.platformDomainId, input.prefix)
        : input.domain;
      const publicRoot = !isPublic && (await platformDomains()).some(row => domain === row.domain || domain.endsWith("." + row.domain));
      if (publicRoot) throw new TRPCError({ code: "FORBIDDEN", message: "该域名属于平台公共域名范围，请使用公共域名模式。" });
      return withKeyedTaskLock(`https-proxy-domain:${domain}`, async () => {
        const reservation = await reserveSpecificHostPort({ hostId: input.hostId, port: input.port, protocol: "tcp",
          isUsed: port => db.isPortUsedOnHost(input.hostId, port, undefined, "tcp") });
        if (!reservation) throw new TRPCError({ code: "CONFLICT", message: proxyErrors.proxy_port_reserved });
        try {
          const [existing] = await proxyRows(`WHERE ${q("domain")} = ?`, [domain]);
          const inUse = (await encryptedResources(`WHERE ${q("serverName")} = ? LIMIT 1`, [domain], "hysteria")).length;
          if (existing || inUse) throw new TRPCError({ code: "CONFLICT", message: "该域名已有代理，请在原节点上继续检测或编辑。" });
          const preflight = isPublic ? null : await proxyPreflight(ctx.user, { ...input, domain }, true);
          const publicIp = preflight ? assertPreflight(preflight) : proxyHostIPv4(host);
          if (!publicIp || (isPublic && (!isHostStatusOnline(host) || !proxyAgentAvailable(input.hostId)))) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: proxyErrors.agent_unavailable });
          }
          // Serialize global domain ownership across simultaneous per-host requests.
          const id = randomBytes(16).toString("hex");
          const credential = sealProxyCredentials(id, {
            username: input.username ?? "fmx-" + randomBytes(6).toString("hex"),
            password: input.password ?? randomBytes(24).toString("base64url"),
          });
          const columns = ["resourceKey", "userId", "hostId", "name", "domain", "port", "publicIp", "credential", "environment", "challengeMethod", "allowHttp", "allowTls", "platformDomainId", "dnsState", "dnsRetryAt"];
          try {
            await executeRaw(`INSERT INTO ${q("https_proxies")} (${columns.map(q).join(",")}) VALUES (${columns.map(() => "?").join(",")})`, [
              id, ctx.user.id, input.hostId, input.name, domain, input.port, publicIp, credential,
              process.env.FORWARDMAX_HTTPS_PROXY_ACME === "staging" ? "staging" : "production",
              preflight?.method ?? null, preflight?.allowHttp ?? false, preflight?.allowTls ?? false,
              isPublic ? input.platformDomainId : null, isPublic ? "pending" : null, isPublic ? Math.floor(Date.now() / 1000) : null,
            ]);
          } catch (error) {
            if ((await proxyRows(`WHERE ${q("domain")} = ? OR (${q("hostId")}=? AND ${q("port")} = ?)`,
              [domain, input.hostId, input.port])).length) {
              throw new TRPCError({ code: "CONFLICT", message: "域名或监听端口已经被占用。" });
            }
            throw error;
          }
          invalidateProxyHosts();
          if (isPublic) void scheduleProxyDns(id).catch(() => {});
          return { id };
        } finally { reservation.release(); }
      });
    });
  }),
  reveal: httpsProcedure.input(idInput).mutation(async ({ ctx, input }) => {
    const node = await ownedProxy(ctx.user, input.id);
    if (Number(node.userId) !== ctx.user.id || node.state === "deleting") {
      throw new TRPCError({ code: "FORBIDDEN", message: "只有代理所有者可以查看凭据。" });
    }
    await proxyHost(ctx.user, Number(node.hostId));
    return proxyCredentials(node);
  }),
  edit: httpsProcedure.input(idInput.extend({ name: httpsProxyName, ...credentialInput })).mutation(({ ctx, input }) =>
    withKeyedTaskLock(`https-proxy:${input.id}`, async () => {
      const node = await ownedProxy(ctx.user, input.id);
      await proxyHost(ctx.user, Number(node.hostId));
      if (node.state === "deleting" || ((input.username !== undefined || input.password !== undefined) && Number(node.userId) !== ctx.user.id)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "此节点无法更改凭据。" });
      }
      const at = Math.floor(Date.now() / 1000);
      if (input.username === undefined && input.password === undefined) {
        await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("name")}= ?, ${q("updatedAt")}= ? WHERE ${q("resourceKey")}= ?`, [input.name, at, input.id]);
      } else {
        const credentials = proxyCredentials(node);
        const updated = sealProxyCredentials(input.id, {
          username: input.username ?? credentials.username, password: input.password ?? credentials.password,
        });
        await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("name")}= ?, ${q("updatedAt")}= ?, ${q("credential")}= ?,
          ${q("revision")}=${q("revision")}+1, ${q("localPhase")}=NULL, ${q("checkError")}=NULL, ${q("lastError")}=NULL,
          ${q("tcpAt")}=NULL, ${q("tlsAt")}=NULL WHERE ${q("resourceKey")}= ?`,
        [input.name, at, updated, input.id]);
      }
      return { ok: true };
    })),
  lifecycle: httpsProcedure.input(idInput.extend({ action: z.enum(["start", "stop", "restart", "delete"]) })).mutation(({ ctx, input }) =>
    withKeyedTaskLock(`https-proxy:${input.id}`, async () => {
      const node = await ownedProxy(ctx.user, input.id);
      if (input.action !== "delete" && input.action !== "stop") await proxyHost(ctx.user, Number(node.hostId));
      if (node.state === "deleting") throw new TRPCError({ code: "CONFLICT", message: "等待 Agent 确认清理。" });
      const state = input.action === "delete" ? "deleting" : input.action === "stop" ? "stopped" : "enabled";
      if (node.platformDomainId && node.dnsState !== "ready") {
        if (input.action === "delete") {
          // Pending DNS resources have never been sent to the Agent.
          await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("state")}=?, ${q("localPhase")}=?, ${q("dnsRetryAt")}=?, ${q("dnsRetryCount")}=0 WHERE ${q("resourceKey")}=?`,
            ["deleting", "deleted", Math.floor(Date.now() / 1000), input.id]);
          return { ok: true };
        }
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请先完成公共域名部署。" });
      }
      if (state !== node.state || input.action === "restart") {
        await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("state")}= ?, ${q("updatedAt")}= ?,
          ${q("revision")}=${q("revision")}+1, ${q("localPhase")}=NULL, ${q("checkError")}=NULL, ${q("lastError")}=NULL,
          ${q("tcpAt")}=NULL, ${q("tlsAt")}=NULL WHERE ${q("resourceKey")}= ?`,
        [state, Math.floor(Date.now() / 1000), input.id]);
      }
      return { ok: true };
    })),
  check: httpsProcedure.input(idInput).mutation(async ({ ctx, input }) => {
    const node = await ownedProxy(ctx.user, input.id);
    await proxyHost(ctx.user, Number(node.hostId));
    if (node.state !== "enabled" || !["listening", "certificate", "failed"].includes(node.localPhase ?? "")) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请等待代理开始部署后再检测。" });
    }
    if (Date.now() - (manualChecks.get(input.id) ?? 0) < 10_000) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "刚执行过检测，请稍后重试。" });
    }
    setBoundedMapValue(manualChecks, input.id, Date.now(), 1024);
    if (node.domesticProbeId) {
      const service = await db.getHostProbeServiceById(Number(node.domesticProbeId));
      if (service && appliesToProxy(service, node)) requestHostTcping(Number(service.hostIds[0]));
    }
    const connection = await checkProxyConnectivity(node, true);
    if (connection.tcp === "ok" && node.localPhase === "listening") return checkProxy(node);
    return { ip: null, error: connection.tcp === "dns_error" ? "dns_lookup" : "probe_failed" };
  }),

});
