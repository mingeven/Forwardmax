import { randomBytes } from "node:crypto";
import { activeClientEntries } from "../../shared/clientEntryAddresses";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Host } from "../../drizzle/schema";
import { httpsProxyDomain, httpsProxyName, proxyErrors } from "../../shared/httpsProxy";
import { encryptedForwardProtocols, HYSTERIA_MIN_AGENT, HYSTERIA_VERSION, REALITY_MAX_RULES, REALITY_MIN_AGENT,
  REALITY_XRAY_VERSION, type EncryptedForwardProtocol } from "../../shared/reality";
import { protectedProcedure, router } from "../_core/trpc";
import { getBundledAgentAssetPath, REALITY_ASSET_NAMES, HYSTERIA_ASSET_NAMES } from "../agentAssets";
import { isAgentVersionAtLeast } from "../agentRouteUtils";
import * as db from "../db";
import { quoteIdentifier as q } from "../dbCompat";
import { executeRaw, insertAndGetId } from "../dbRuntime";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { publicProxyIPv4 } from "../httpsProxyProbe";
import { proxyDNS, proxyHostIPv4, proxyRows } from "../httpsProxyService";
import { CloudflareDnsError, ensureProxyDns, platformDomains, proxyDomainPrefix,
  removeProxyDns, resolvePlatformProxyDomain } from "../httpsProxyDomains";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { requirePlatformAdministrator } from "../platformAdministrator";
import { isPortAllowedByPolicy, portPolicyFrom } from "../portPolicy";
import { releaseHostPortReservations, reserveAvailableHostPort, reserveSpecificHostPort, type HostPortReservation } from "../portReservations";
import { createHysteriaCredential, createRealityCredential, hysteriaCredential, hysteriaTrust, realityAgentAvailable, realityCredential,
  realityEnrollment, realityKey, realityView, resourceTable, resources, ruleTable, rules, type RealityResource } from "../realityService";
import { realityPresets, realitySites, saveRealitySite, selectRealitySite } from "../realitySites";
import { checkRealitySetup, realitySetupAvailable } from "../realitySetup";

const https = protectedProcedure.use(({ ctx, next }) => {
  if (!ctx.req.secure || ctx.impersonation) throw new TRPCError({ code: "FORBIDDEN", message: "请通过 HTTPS 以自己的账号操作。" });
  return next();
});
const provision = https.use(async ({ ctx, next }) => {
  await requirePlatformAdministrator(ctx.user, ctx.impersonation);
  return next();
});
const idInput = z.object({ id: realityKey });
const id = z.number().int().positive();
const ipv4 = z.string().trim().refine(publicProxyIPv4, "请输入公网 IPv4 地址");
const port = z.number().int().min(1).max(65535);
const protocol = z.enum(encryptedForwardProtocols).default("reality");
const resourceInput = z.object({ id, protocol });
const ruleInput = z.object({ name: httpsProxyName, port, targetIP: ipv4, targetPort: port,
  hopPorts: z.union([z.literal(0), z.number().int().min(2).max(8)]).optional() });
const resourceCommon = z.object({ name: httpsProxyName, hostId: id, rateMbps: z.number().min(0).max(10000) });
const resourceCreate = resourceCommon.extend({
  protocol,
  manual: z.object({ coverIP: ipv4, serverName: httpsProxyDomain }).optional(),
  site: z.discriminatedUnion("mode", [z.object({ mode: z.literal("preset"), serverName: httpsProxyDomain }),
    z.object({ mode: z.literal("custom"), serverName: httpsProxyDomain })]).optional(),
  domain: httpsProxyDomain.optional(),
  platform: z.object({ id, prefix: proxyDomainPrefix.optional() }).optional(),
  privateCA: z.literal(true).optional(),
  congestion: z.discriminatedUnion("mode", [z.object({ mode: z.literal("bbr") }),
    z.object({ mode: z.literal("brutal"), sendMbps: z.number().int().min(1).max(1000), receiveMbps: z.number().int().min(1).max(1000) })]).optional(),
});

const minimumAgent = (kind: EncryptedForwardProtocol) => kind === "hysteria" ? HYSTERIA_MIN_AGENT : REALITY_MIN_AGENT;

function hostReadiness(host: Host, kind: EncryptedForwardProtocol) {
  if (!proxyHostIPv4(host)) return "主机缺少公网 IPv4";
  if (host.blockTls || host.blockHttp || host.blockSocks) return "主机的协议过滤不允许加密转发";
  if (!isHostStatusOnline(host)) return "Agent 离线";
  if (realityEnrollment(Number(host.id)) === false) return "Agent 接入方式不符合要求，请使用 HTTPS 和新版认证";
  if (realityAgentAvailable(Number(host.id), kind)) return null;
  if (host.agentVersion && !isAgentVersionAtLeast(host.agentVersion, minimumAgent(kind))) {
    return `Agent ${host.agentVersion} 版本过低，需要 ${minimumAgent(kind)} 或更新版本`;
  }
  if (realityEnrollment(Number(host.id)) === true) return "Agent 尚未上报此协议的运行能力";
  return "尚未收到 Agent 的 HTTPS 认证心跳，请检查接入方式";
}

async function hostConfig(hostId: number, kind: EncryptedForwardProtocol) {
  const host = await db.getHostById(hostId) as Host | undefined;
  const publicIp = host && proxyHostIPv4(host);
  if (!host || !publicIp) throw new TRPCError({ code: "BAD_REQUEST", message: "请选择具备公网 IPv4 的受管主机。" });
  if (!isHostStatusOnline(host) || realityEnrollment(hostId) === false || !realityAgentAvailable(hostId, kind)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: hostReadiness(host, kind) ?? "等待 Agent 上报协议状态。" });
  }
  return { host, publicIp };
}

function bundled(kind: EncryptedForwardProtocol) {
  const [version, names] = kind === "hysteria" ? [HYSTERIA_VERSION, HYSTERIA_ASSET_NAMES] : [REALITY_XRAY_VERSION, REALITY_ASSET_NAMES];
  return names.every(asset => getBundledAgentAssetPath(version, asset));
}

const owner = `WHERE ${q("userId")} = ?`;
const resourceOwner = `WHERE ${q("id")} = ? AND ${q("userId")} = ?`;
const hostOnly = `WHERE ${q("hostId")} = ?`;
const ruleOwner = `WHERE ${q("ruleKey")} = ? AND ${q("userId")} = ?`;

async function ownedResource(resourceId: number, userId: number, kind: EncryptedForwardProtocol) {
  const [resource] = await resources(resourceOwner, [resourceId, userId], kind);
  if (!resource) throw new TRPCError({ code: "NOT_FOUND", message: "转发资源不存在。" });
  return resource;
}

async function ownedRule(ruleKey: string, userId: number) {
  const rows = await Promise.all(encryptedForwardProtocols.map(kind => rules(ruleOwner, [ruleKey, userId], kind)));
  const [rule] = rows.flat();
  if (!rule) throw new TRPCError({ code: "NOT_FOUND", message: "规则不存在。" });
  return rule;
}

function assertHostAllows(host: Host, port?: number) {
  if (host.blockTls || host.blockHttp || host.blockSocks ||
      (port !== undefined && !isPortAllowedByPolicy(port, portPolicyFrom(host)))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "主机协议过滤或端口策略不允许使用此转发。" });
  }
}

async function reservedPort<T>(host: Host, port: number, kind: EncryptedForwardProtocol, work: () => Promise<T>, hopPorts = 0) {
  const protocol = kind === "hysteria" ? "udp" : "tcp";
  const count = Math.max(1, hopPorts);
  if ((hopPorts && kind !== "hysteria") || port + count - 1 > 65535) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "UDP 端口跳跃范围无效。" });
  }
  const hostId = Number(host.id);
  const reservations: HostPortReservation[] = [];
  try {
    for (let candidate = port; candidate < port + count; candidate++) {
      assertHostAllows(host, candidate);
      const reservation = await reserveSpecificHostPort({ hostId, port: candidate, protocol,
        isUsed: value => db.isPortUsedOnHost(hostId, value, undefined, protocol) });
      if (!reservation) throw new TRPCError({ code: "CONFLICT", message: `该主机的 ${protocol.toUpperCase()} ${candidate} 端口已被占用。` });
      reservations.push(reservation);
    }
    if (hopPorts && !await checkRealitySetup(hostId, { address: proxyHostIPv4(host)!, port, count })) {
      throw new TRPCError({ code: "CONFLICT", message: "入口无法同时绑定所选 UDP 范围，请选择连续空闲端口。" });
    }
    return await work();
  } finally { releaseHostPortReservations(reservations); }
}

function differentTarget(target: string, ingress: string) {
  if (target === ingress) throw new TRPCError({ code: "BAD_REQUEST", message: "目标 IPv4 不能是入口主机自身。" });
}

function dnsOwner(resource: RealityResource) {
  return { dnsOwner: "hysteria" as const, resourceKey: resource.resourceKey!, publicIp: resource.publicIp!,
    domain: resource.serverName, platformDomainId: resource.platformDomainId ?? null, dnsRecordId: resource.dnsRecordId ?? null };
}

async function provisionDNS(resource: RealityResource, rejectOccupied = false) {
  try {
    const record = await ensureProxyDns(dnsOwner(resource));
    await executeRaw(`UPDATE ${q("hysteria_resources")} SET ${q("dnsRecordId")} = ? WHERE ${q("id")} = ?`, [record, resource.id]);
    return null;
  } catch (error) {
    if (!(error instanceof CloudflareDnsError) || (rejectOccupied && error.nameOccupied)) throw error;
    return proxyErrors[error.code] ?? "公共域名尚未就绪，请检查配置后重试。";
  }
}

async function assertResourceDNS(resource: RealityResource, publicIp: string) {
  if (resource.enabled === false || resource.enabled === 0) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "此转发资源已停用，请先启用资源。" });
  }
  if (resource.protocol !== "hysteria") return;
  if (resource.publicIp !== publicIp) throw new TRPCError({ code: "CONFLICT", message: "主机公网 IPv4 已变更，请创建新的域名资源。" });
  if (resource.privateCA) return;
  if (resource.platformDomainId && !resource.dnsRecordId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "平台 DNS 尚未配置，请在端口转发资源中重试。" });
  const result = await proxyDNS(resource.serverName, publicIp);
  if (result.error) throw new TRPCError({ code: "PRECONDITION_FAILED", message: proxyErrors[result.error] });
}

function createCredential(kind: EncryptedForwardProtocol, key: string) {
  return kind === "hysteria" ? createHysteriaCredential(key) : createRealityCredential(key);
}

export const realityRouter = router({
  sites: provision.query(async () => {
    const saved = await realitySites();
    const entries = realityPresets.map(serverName => ({ serverName, preset: true, enabled: true }));
    return [...entries, ...saved.filter(site => !realityPresets.includes(site.serverName))
      .map(({ serverName, enabled }) => ({ serverName, preset: false, enabled: Boolean(enabled) }))];
  }),
  saveSite: provision.input(z.object({ serverName: httpsProxyDomain, enabled: z.boolean() }))
    .mutation(({ input }) => saveRealitySite(input.serverName, input.enabled)),
  platformDomains: provision.query(async () => (await platformDomains()).filter(domain => domain.enabled)
    .map(domain => ({ id: domain.id, domain: domain.domain }))),
  listResources: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.impersonation) return [];
    const rows = await Promise.all(encryptedForwardProtocols.map(kind => resources(`${owner} ORDER BY id DESC`, [ctx.user.id], kind)));
    return rows.flat().map(({ id, hostId, name, serverName, protocol, coverIP, coverSiteId, coverCheckedAt, rateMbps, platformDomainId, dnsRecordId, privateCA, congestion, enabled }) => ({
      id, hostId, name, serverName, protocol, coverIP, coverSiteId, coverCheckedAt, rateMbps,
      platform: Boolean(platformDomainId), pendingDNS: Boolean(platformDomainId && !dnsRecordId),
      privateCA: Boolean(privateCA), congestion: congestion ?? null,
      enabled: enabled !== 0 && enabled !== false,
      available: realityAgentAvailable(Number(hostId), protocol),
      componentVersion: protocol === "reality" ? REALITY_XRAY_VERSION : HYSTERIA_VERSION,
    }));
  }),
  hosts: protectedProcedure.input(z.object({ protocol }).optional()).query(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    const kind = input?.protocol ?? "reality";
    const hosts = await db.getHosts() as Host[];
    return { bundled: bundled(kind), minimumAgent: minimumAgent(kind),
      hosts: hosts.map(host => {
        const issue = hostReadiness(host, kind) ?? (!realitySetupAvailable(Number(host.id)) ? "创建新资源需要 Agent 2.2.228 的 HTTPS 入口探测能力" : null);
        return { id: Number(host.id), name: host.name, address: proxyHostIPv4(host), available: !issue, issue };
      }) };
  }),
  createResource: provision.input(resourceCreate).mutation(({ ctx, input }) => withKeyedTaskLock(`https-proxy-host:${input.hostId}`, async () => {
    const kind = input.protocol;
    const { host, publicIp } = await hostConfig(input.hostId, kind);
    assertHostAllows(host);
    if (!bundled(kind)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "当前主控缺少对应组件的双架构工件。" });
    if (!realitySetupAvailable(input.hostId)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请升级入口至 Agent 2.2.228 并等待新版探测能力上线。" });
    const existing = await resources(hostOnly, [input.hostId], kind);
    if (existing.length >= REALITY_MAX_RULES) throw new TRPCError({ code: "CONFLICT", message: "该主机的资源数量已达上限。" });
    const shared = { name: input.name, userId: ctx.user.id, hostId: input.hostId, rateMbps: input.rateMbps };
    if (kind === "reality") {
      if (input.manual && input.site) throw new TRPCError({ code: "BAD_REQUEST", message: "请选择一种站点配置方式。" });
      const selected = await selectRealitySite(publicIp, input.site ?? (input.manual && {
        coverIP: input.manual.coverIP, serverName: input.manual.serverName,
      }), (address, serverName) => checkRealitySetup(input.hostId, { address, serverName }));
      await insertAndGetId("reality_resources", { ...shared, ...selected });
      return { ok: true, dnsError: null };
    }

    if ([input.platform, input.domain, input.privateCA].filter(Boolean).length !== 1) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "请选择一种证书配置方式。" });
    }
    const limits = input.congestion?.mode === "brutal"
      ? { congestion: "brutal" as const, sendMbps: input.congestion.sendMbps, receiveMbps: input.congestion.receiveMbps }
      : { congestion: "bbr" as const };
    if (input.privateCA) {
      const resourceKey = randomBytes(16).toString("hex");
      await insertAndGetId("hysteria_resources", { ...shared, ...limits, resourceKey, publicIp,
        serverName: `hy2-${resourceKey}.invalid`, privateCA: true });
      return { ok: true, dnsError: null };
    }
    const automatic = input.platform !== undefined && input.platform.prefix === undefined;
    for (let attempt = 0; attempt < (automatic ? 4 : 1); attempt++) {
      const domain = input.platform ? await resolvePlatformProxyDomain(ctx.user, input.platform.id,
        input.platform.prefix ?? `hy2-${randomBytes(6).toString("hex")}`) : input.domain!;
      const result = await withKeyedTaskLock(`https-proxy-domain:${domain}`, async () => {
        if (!input.platform && (await platformDomains()).some(row => domain === row.domain || domain.endsWith("." + row.domain))) {
          throw new TRPCError({ code: "FORBIDDEN", message: "该域名属于平台公共域名范围，请使用公共域名模式。" });
        }
        if ((await proxyRows(`WHERE ${q("domain")} = ?`, [domain])).length ||
            (await resources(`WHERE ${q("serverName")} = ?`, [domain], kind)).length) return null;
        const resourceKey = randomBytes(16).toString("hex");
        const fields = { ...shared, ...limits, resourceKey, publicIp, serverName: domain, platformDomainId: input.platform?.id ?? null };
        const created = Number(await insertAndGetId("hysteria_resources", fields));
        try {
          const dnsError = input.platform ? await provisionDNS({ ...fields, id: created, protocol: kind }, automatic) : null;
          return { ok: true, dnsError };
        } catch (error) {
          if (!(error instanceof CloudflareDnsError && automatic && error.nameOccupied)) throw error;
          // The DNS lookup proved another owner already holds this name. No record was written.
          await executeRaw(`DELETE FROM ${q("hysteria_resources")} WHERE ${q("id")} = ?`, [created]);
          return null;
        }
      });
      if (result) return result;
    }
    throw new TRPCError({ code: "CONFLICT", message: automatic ? "未能分配可用的公共域名前缀，请重试。" : "该域名已归属另一项资源。" });
  })),
  updateResource: provision.input(resourceInput.extend({ name: httpsProxyName.optional(),
    rateMbps: z.number().min(0).max(10000).optional(), enabled: z.boolean().optional() })).mutation(async ({ ctx, input }) => {
    const first = await ownedResource(input.id, ctx.user.id, input.protocol);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const resource = await ownedResource(input.id, ctx.user.id, input.protocol);
      const rateChanged = input.rateMbps !== undefined && input.rateMbps !== Number(resource.rateMbps);
      if (input.enabled === false || rateChanged) {
        const linked = await rules(`WHERE ${q("resourceId")} = ?`, [input.id], input.protocol);
        if (linked.some(rule => rule.state !== "stopped" || realityView(rule).phase !== "stopped")) {
          throw new TRPCError({ code: "CONFLICT", message: "请先停止关联规则并等待 Agent 确认，再停用资源或修改限速。" });
        }
      }
      await executeRaw(`UPDATE ${q(resourceTable(input.protocol))} SET ${q("name")} = ?, ${q("rateMbps")} = ?, ${q("enabled")} = ? ${resourceOwner}`,
        [input.name ?? resource.name, input.rateMbps ?? Number(resource.rateMbps), input.enabled ?? (resource.enabled !== 0 && resource.enabled !== false), input.id, ctx.user.id]);
      return { ok: true };
    });
  }),
  retryDNS: provision.input(z.object({ id })).mutation(async ({ ctx, input }) => {
    const first = await ownedResource(input.id, ctx.user.id, "hysteria");
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const resource = await ownedResource(input.id, ctx.user.id, "hysteria");
      if (!resource.platformDomainId) throw new TRPCError({ code: "BAD_REQUEST" });
      const error = await provisionDNS(resource);
      if (error) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error });
      return { ok: true };
    });
  }),
  deleteResource: provision.input(resourceInput).mutation(async ({ ctx, input }) => {
    const first = await ownedResource(input.id, ctx.user.id, input.protocol);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const resource = await ownedResource(input.id, ctx.user.id, input.protocol);
      if ((await rules(`WHERE ${q("resourceId")} = ? LIMIT 1`, [input.id], input.protocol)).length) {
        throw new TRPCError({ code: "CONFLICT", message: "请先删除此资源关联的转发规则，并等待节点确认。" });
      }
      const remove = () => executeRaw(`DELETE FROM ${q(resourceTable(input.protocol))} ${resourceOwner}`, [input.id, ctx.user.id]);
      if (input.protocol === "hysteria" && resource.platformDomainId) {
        await withKeyedTaskLock(`https-proxy-domain:${resource.serverName}`, async () => {
          if ((await proxyRows(`WHERE ${q("domain")} = ?`, [resource.serverName])).length) {
            throw new TRPCError({ code: "CONFLICT", message: "此域名仍被其他代理引用，无法清理。" });
          }
          try { await removeProxyDns(dnsOwner(resource)); }
          catch (error) {
            if (error instanceof CloudflareDnsError) throw new TRPCError({ code: "CONFLICT", message: proxyErrors[error.code] });
            throw error;
          }
          await remove();
        });
      } else await remove();
      return { ok: true };
    });
  }),
  listRules: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.impersonation) return [];
    const [rows, links] = await Promise.all([
      Promise.all(encryptedForwardProtocols.map(kind => rules(`${owner} ORDER BY id DESC`, [ctx.user.id], kind))),
      Promise.all(encryptedForwardProtocols.map(kind => resources(owner, [ctx.user.id], kind))),
    ]);
    const entries = rows.flat();
    const hosts = await db.getHostsByIds(entries.map(row => Number(row.hostId)));
    const clientEntries = new Map(hosts.map(host => [Number(host.id), activeClientEntries(host.clientEntryAddresses)]));
    return entries.map(row => ({
      id: row.ruleKey, name: row.name, hostId: Number(row.hostId), resourceId: Number(row.resourceId),
      resourceName: links.flat().find(resource => resource.protocol === row.protocol && Number(resource.id) === Number(row.resourceId))?.name ?? null,
      protocol: row.protocol, publicIp: row.publicIp, port: Number(row.port), targetIP: row.targetIP, targetPort: Number(row.targetPort),
      state: row.state, hopPorts: Number(row.hopPorts ?? 0), clientEntries: clientEntries.get(Number(row.hostId)) ?? [], ...realityView(row),
    }));
  }),
  createRule: provision.input(ruleInput.extend({ port: port.optional(), resourceId: id, protocol })).mutation(async ({ ctx, input }) => {
    const kind = input.protocol;
    const first = await ownedResource(input.resourceId, ctx.user.id, kind);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const resource = await ownedResource(input.resourceId, ctx.user.id, kind);
      const hostId = Number(resource.hostId);
      const { host, publicIp } = await hostConfig(hostId, kind);
      differentTarget(input.targetIP, publicIp);
      if ((await Promise.all(encryptedForwardProtocols.map(type => rules(hostOnly, [hostId], type)))).flat().length >= REALITY_MAX_RULES) {
        throw new TRPCError({ code: "CONFLICT", message: "该主机的加密转发规则数量已达上限。" });
      }
      await assertResourceDNS(resource, publicIp);
      const ruleKey = randomBytes(16).toString("hex");
      const persist = async (allocatedPort: number) => {
        await insertAndGetId(ruleTable(kind), {
          ruleKey, userId: ctx.user.id, hostId, resourceId: input.resourceId, publicIp, name: input.name,
          port: allocatedPort, targetIP: input.targetIP, targetPort: input.targetPort, state: "enabled",
          credential: createCredential(kind, ruleKey), ...(kind === "hysteria" && { reservedPort: allocatedPort, hopPorts: input.hopPorts ?? 0 }),
        });
        return { id: ruleKey, port: allocatedPort };
      };
      if (input.port !== undefined) return reservedPort(host, input.port, kind, () => persist(input.port!), input.hopPorts);
      if (kind !== "reality" || input.hopPorts) throw new TRPCError({ code: "BAD_REQUEST", message: "请输入入口 UDP 端口。" });
      const reservation = await reserveAvailableHostPort({ hostId, protocol: "tcp",
        findPort: ports => db.findAvailablePort(hostId, null, null, "tcp", ports),
        isUsed: candidate => db.isPortUsedOnHost(hostId, candidate, undefined, "tcp"),
      });
      if (!reservation) throw new TRPCError({ code: "CONFLICT", message: "入口允许的范围内没有可用 TCP 端口。" });
      try { return await persist(reservation.port); } finally { reservation.release(); }
    });
  }),
  updateRule: provision.input(ruleInput.merge(idInput)).mutation(async ({ ctx, input }) => {
    const first = await ownedRule(input.id, ctx.user.id);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const row = await ownedRule(input.id, ctx.user.id);
      if (row.state === "delete") throw new TRPCError({ code: "CONFLICT", message: "规则正在删除。" });
      const kind = row.protocol;
      const hopPorts = input.hopPorts ?? Number(row.hopPorts ?? 0);
      const portChanged = Number(row.port) !== input.port || hopPorts !== Number(row.hopPorts ?? 0);
      const runtimeChanged = row.targetIP !== input.targetIP || Number(row.targetPort) !== input.targetPort || portChanged;
      const current = runtimeChanged ? await hostConfig(Number(row.hostId), kind) : null;
      if (current) differentTarget(input.targetIP, current.publicIp);
      if (portChanged && (row.state !== "stopped" || realityView(row).phase !== "stopped")) {
        throw new TRPCError({ code: "CONFLICT", message: "请先停止规则，待 Agent 确认后再修改监听端口。" });
      }
      const update = async () => {
        await executeRaw(`UPDATE ${q(ruleTable(kind))} SET ${q("name")} = ?, ${q("port")} = ?, ${q("targetIP")} = ?,
          ${q("targetPort")} = ?, ${q("revision")} = ? ${kind === "hysteria" ? `, ${q("hopPorts")} = ?` : ""} WHERE ${q("ruleKey")} = ?`,
          [input.name, input.port, input.targetIP, input.targetPort, Number(row.revision) + Number(runtimeChanged),
            ...(kind === "hysteria" ? [hopPorts] : []), row.ruleKey]);
        return { ok: true };
      };
      return portChanged && current ? reservedPort(current.host, input.port, kind, update, hopPorts) : update();
    });
  }),
  changeRule: provision.input(idInput.extend({ action: z.enum(["enable", "stop", "delete", "rotate", "retry"]) }))
    .mutation(async ({ ctx, input }) => {
      const first = await ownedRule(input.id, ctx.user.id);
      return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
        const rule = await ownedRule(input.id, ctx.user.id);
        if (rule.state === "delete") throw new TRPCError({ code: "CONFLICT", message: "规则正在删除。" });
        const kind = rule.protocol;
        const state = input.action === "enable" ? "enabled" : input.action === "stop" ? "stopped" :
          input.action === "delete" ? "delete" : rule.state;
        const credential = input.action === "rotate" ? createCredential(kind, rule.ruleKey) : rule.credential;
        const update = async () => {
          const setReservation = kind === "hysteria" && state === "enabled";
          await executeRaw(`UPDATE ${q(ruleTable(kind))} SET ${q("state")} = ?, ${q("revision")} = ?, ${q("credential")} = ?
            ${setReservation ? `, ${q("reservedPort")} = ?` : ""} WHERE ${q("ruleKey")} = ?`,
            [state, Number(rule.revision) + 1, credential, ...(setReservation ? [Number(rule.port)] : []), rule.ruleKey]);
          return { ok: true };
        };
        if (state === "enabled") {
          const { host, publicIp } = await hostConfig(Number(rule.hostId), kind);
          if (rule.publicIp !== publicIp) throw new TRPCError({ code: "CONFLICT", message: "主机公网 IPv4 已变更，请停止并重建此规则。" });
          assertHostAllows(host, Number(rule.port));
          const resource = await ownedResource(Number(rule.resourceId), ctx.user.id, kind);
          await assertResourceDNS(resource, publicIp);
          if (kind === "hysteria" && rule.reservedPort === null) return reservedPort(host, Number(rule.port), kind, update, Number(rule.hopPorts ?? 0));
        }
        return update();
      });
    }),
  connection: https.input(idInput).mutation(async ({ ctx, input }) => {
    const rule = await ownedRule(input.id, ctx.user.id);
    if (rule.state !== "enabled" || realityView(rule).phase !== "running") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请等待规则通过实际连接检测。" });
    }
    const resource = await ownedResource(rule.resourceId, ctx.user.id, rule.protocol);
    ctx.res.setHeader?.("Cache-Control", "no-store");
    const host = await db.getHostById(Number(rule.hostId));
    const clientEntries = activeClientEntries(host?.clientEntryAddresses);
    const address = { address: clientEntries[0]?.address ?? rule.publicIp, clientEntries, port: Number(rule.port), serverName: resource.serverName };
    if (rule.protocol === "hysteria") return { ...address, protocol: "hysteria" as const, ...hysteriaCredential(rule),
      privateCA: Boolean(resource.privateCA), trust: hysteriaTrust(rule), hopPorts: Number(rule.hopPorts ?? 0), congestion: resource.congestion ?? null };
    const { uuid, publicKey, shortID } = realityCredential(rule);
    return { ...address, protocol: "reality" as const, uuid, publicKey, shortID };
  }),
});
