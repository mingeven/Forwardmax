import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Host } from "../../drizzle/schema";
import { httpsProxyDomain, httpsProxyName, proxyErrors } from "../../shared/httpsProxy";
import { encryptedForwardProtocols, HYSTERIA_MIN_AGENT, HYSTERIA_VERSION, REALITY_MAX_RULES, REALITY_MIN_AGENT,
  REALITY_XRAY_VERSION, type EncryptedForwardProtocol } from "../../shared/reality";
import { protectedProcedure, router } from "../_core/trpc";
import { getBundledAgentAssetPath, REALITY_ASSET_NAMES, HYSTERIA_ASSET_NAMES } from "../agentAssets";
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
import { reserveSpecificHostPort } from "../portReservations";
import { createHysteriaCredential, createRealityCredential, hysteriaCredential, realityAgentAvailable, realityCredential,
  realityKey, realityView, resourceTable, resources, ruleTable, rules, type RealityResource } from "../realityService";
import { realitySites, saveRealitySite, selectRealitySite } from "../realitySites";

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
const ruleInput = z.object({ name: httpsProxyName, port, targetIP: ipv4, targetPort: port });
const resourceCommon = z.object({ name: httpsProxyName, hostId: id, rateMbps: z.number().min(0).max(10000) });
const resourceCreate = resourceCommon.extend({
  protocol,
  manual: z.object({ coverIP: ipv4, serverName: httpsProxyDomain, authorized: z.literal(true) }).optional(),
  domain: httpsProxyDomain.optional(),
  platform: z.object({ id, prefix: proxyDomainPrefix }).optional(),
});

async function hostConfig(hostId: number, kind: EncryptedForwardProtocol) {
  const host = await db.getHostById(hostId) as Host | undefined;
  const publicIp = host && proxyHostIPv4(host);
  if (!host || !publicIp) throw new TRPCError({ code: "BAD_REQUEST", message: "请选择具备公网 IPv4 的受管主机。" });
  if (!isHostStatusOnline(host) || !realityAgentAvailable(hostId, kind)) {
    const minimum = kind === "hysteria" ? HYSTERIA_MIN_AGENT : REALITY_MIN_AGENT;
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `请让节点通过 HTTPS 上线并升级至支持版本 Agent ${minimum}。` });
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

async function reservedPort<T>(host: Host, port: number, kind: EncryptedForwardProtocol, work: () => Promise<T>) {
  assertHostAllows(host, port);
  const protocol = kind === "hysteria" ? "udp" : "tcp";
  const reservation = await reserveSpecificHostPort({
    hostId: Number(host.id), port, protocol, isUsed: candidate => db.isPortUsedOnHost(Number(host.id), candidate, undefined, protocol),
  });
  if (!reservation) throw new TRPCError({ code: "CONFLICT", message: `该主机的 ${protocol.toUpperCase()} 监听端口已被占用。` });
  try { return await work(); } finally { reservation.release(); }
}

function differentTarget(target: string, ingress: string) {
  if (target === ingress) throw new TRPCError({ code: "BAD_REQUEST", message: "目标 IPv4 不能是入口主机自身。" });
}

function dnsOwner(resource: RealityResource) {
  return { dnsOwner: "hysteria" as const, resourceKey: resource.resourceKey!, publicIp: resource.publicIp!,
    domain: resource.serverName, platformDomainId: resource.platformDomainId ?? null, dnsRecordId: resource.dnsRecordId ?? null };
}

async function provisionDNS(resource: RealityResource) {
  try {
    const record = await ensureProxyDns(dnsOwner(resource));
    await executeRaw(`UPDATE ${q("hysteria_resources")} SET ${q("dnsRecordId")} = ? WHERE ${q("id")} = ?`, [record, resource.id]);
    return null;
  } catch (error) {
    if (!(error instanceof CloudflareDnsError)) throw error;
    return proxyErrors[error.code] ?? "公共域名尚未就绪，请检查配置后重试。";
  }
}

async function assertResourceDNS(resource: RealityResource, publicIp: string) {
  if (resource.protocol !== "hysteria") return;
  if (resource.publicIp !== publicIp) throw new TRPCError({ code: "CONFLICT", message: "主机公网 IPv4 已变更，请创建新的域名资源。" });
  if (resource.platformDomainId && !resource.dnsRecordId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "平台 DNS 尚未配置，请在端口转发资源中重试。" });
  const result = await proxyDNS(resource.serverName, publicIp);
  if (result.error) throw new TRPCError({ code: "PRECONDITION_FAILED", message: proxyErrors[result.error] });
}

function createCredential(kind: EncryptedForwardProtocol, key: string) {
  return kind === "hysteria" ? createHysteriaCredential(key) : createRealityCredential(key);
}

export const realityRouter = router({
  sites: provision.query(realitySites),
  saveSite: provision.input(z.object({ serverName: httpsProxyDomain, enabled: z.boolean(), authorized: z.literal(true) }))
    .mutation(({ input }) => saveRealitySite(input.serverName, input.enabled)),
  platformDomains: provision.query(async () => (await platformDomains()).filter(domain => domain.enabled)
    .map(domain => ({ id: domain.id, domain: domain.domain }))),
  listResources: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.impersonation) return [];
    const rows = await Promise.all(encryptedForwardProtocols.map(kind => resources(`${owner} ORDER BY id DESC`, [ctx.user.id], kind)));
    return rows.flat().map(({ id, hostId, name, serverName, protocol, coverIP, coverSiteId, coverCheckedAt, rateMbps, platformDomainId, dnsRecordId }) => ({
      id, hostId, name, serverName, protocol, coverIP, coverSiteId, coverCheckedAt, rateMbps,
      platform: Boolean(platformDomainId), pendingDNS: Boolean(platformDomainId && !dnsRecordId),
      available: realityAgentAvailable(Number(hostId), protocol),
      componentVersion: protocol === "reality" ? REALITY_XRAY_VERSION : HYSTERIA_VERSION,
    }));
  }),
  hosts: protectedProcedure.input(z.object({ protocol }).optional()).query(async ({ ctx, input }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    const kind = input?.protocol ?? "reality";
    const hosts = await db.getHosts() as Host[];
    return { bundled: bundled(kind), minimumAgent: kind === "reality" ? REALITY_MIN_AGENT : HYSTERIA_MIN_AGENT,
      hosts: hosts.filter(host => proxyHostIPv4(host)).map(host => ({
        id: Number(host.id), name: host.name, address: proxyHostIPv4(host),
        available: isHostStatusOnline(host) && realityAgentAvailable(Number(host.id), kind),
      })) };
  }),
  createResource: provision.input(resourceCreate).mutation(({ ctx, input }) => withKeyedTaskLock(`https-proxy-host:${input.hostId}`, async () => {
    const kind = input.protocol;
    const { host, publicIp } = await hostConfig(input.hostId, kind);
    assertHostAllows(host);
    if (!bundled(kind)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "当前主控缺少对应组件的双架构工件。" });
    const existing = await resources(hostOnly, [input.hostId], kind);
    if (existing.length >= REALITY_MAX_RULES) throw new TRPCError({ code: "CONFLICT", message: "该主机的资源数量已达上限。" });
    const shared = { name: input.name, userId: ctx.user.id, hostId: input.hostId, rateMbps: input.rateMbps };
    if (kind === "reality") {
      const manual = input.manual && { coverIP: input.manual.coverIP, serverName: input.manual.serverName };
      const selected = await selectRealitySite(publicIp, manual);
      await insertAndGetId("reality_resources", { ...shared, ...selected });
      return { ok: true, dnsError: null };
    }

    if (Boolean(input.platform) === Boolean(input.domain)) throw new TRPCError({ code: "BAD_REQUEST", message: "请选择一种域名来源。" });
    const domain = input.platform ? await resolvePlatformProxyDomain(ctx.user, input.platform.id, input.platform.prefix) : input.domain!;
    return withKeyedTaskLock(`https-proxy-domain:${domain}`, async () => {
      if (!input.platform && (await platformDomains()).some(row => domain === row.domain || domain.endsWith("." + row.domain))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "该域名属于平台公共域名范围，请使用公共域名模式。" });
      }
      if ((await proxyRows(`WHERE ${q("domain")} = ?`, [domain])).length ||
          (await resources(`WHERE ${q("serverName")} = ?`, [domain], kind)).length) {
        throw new TRPCError({ code: "CONFLICT", message: "该域名已归属另一项资源。" });
      }
      const resourceKey = randomBytes(16).toString("hex");
      const fields = { ...shared, resourceKey, publicIp, serverName: domain, platformDomainId: input.platform?.id ?? null };
      const created = Number(await insertAndGetId("hysteria_resources", fields));
      const dnsError = input.platform ? await provisionDNS({ ...fields, id: created, protocol: kind }) : null;
      return { ok: true, dnsError };
    });
  })),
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
    return rows.flat().map(row => ({
      id: row.ruleKey, name: row.name, hostId: Number(row.hostId), resourceId: Number(row.resourceId),
      resourceName: links.flat().find(resource => resource.protocol === row.protocol && Number(resource.id) === Number(row.resourceId))?.name ?? null,
      protocol: row.protocol, publicIp: row.publicIp, port: Number(row.port), targetIP: row.targetIP, targetPort: Number(row.targetPort),
      state: row.state, ...realityView(row),
    }));
  }),
  createRule: provision.input(ruleInput.extend({ resourceId: id, protocol })).mutation(async ({ ctx, input }) => {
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
      return reservedPort(host, input.port, kind, async () => {
        await insertAndGetId(ruleTable(kind), {
          ruleKey, userId: ctx.user.id, hostId, resourceId: input.resourceId, publicIp, name: input.name,
          port: input.port, targetIP: input.targetIP, targetPort: input.targetPort, state: "enabled",
          credential: createCredential(kind, ruleKey), ...(kind === "hysteria" && { reservedPort: input.port }),
        });
        return { id: ruleKey };
      });
    });
  }),
  updateRule: provision.input(ruleInput.merge(idInput)).mutation(async ({ ctx, input }) => {
    const first = await ownedRule(input.id, ctx.user.id);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const row = await ownedRule(input.id, ctx.user.id);
      if (row.state === "delete") throw new TRPCError({ code: "CONFLICT", message: "规则正在删除。" });
      const kind = row.protocol;
      const { host, publicIp } = await hostConfig(Number(row.hostId), kind);
      differentTarget(input.targetIP, publicIp);
      const portChanged = Number(row.port) !== input.port;
      const runtimeChanged = row.targetIP !== input.targetIP || Number(row.targetPort) !== input.targetPort || portChanged;
      if (portChanged && (row.state !== "stopped" || realityView(row).phase !== "stopped")) {
        throw new TRPCError({ code: "CONFLICT", message: "请先停止规则，待 Agent 确认后再修改监听端口。" });
      }
      const update = async () => {
        await executeRaw(`UPDATE ${q(ruleTable(kind))} SET ${q("name")} = ?, ${q("port")} = ?, ${q("targetIP")} = ?,
          ${q("targetPort")} = ?, ${q("revision")} = ? WHERE ${q("ruleKey")} = ?`,
          [input.name, input.port, input.targetIP, input.targetPort, Number(row.revision) + Number(runtimeChanged), row.ruleKey]);
        return { ok: true };
      };
      return portChanged ? reservedPort(host, input.port, kind, update) : update();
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
          if (kind === "hysteria" && rule.reservedPort === null) return reservedPort(host, Number(rule.port), kind, update);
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
    const address = { address: rule.publicIp, port: Number(rule.port), serverName: resource.serverName };
    if (rule.protocol === "hysteria") return { ...address, protocol: "hysteria" as const, ...hysteriaCredential(rule) };
    const { uuid, publicKey, shortID } = realityCredential(rule);
    return { ...address, protocol: "reality" as const, uuid, publicKey, shortID };
  }),
});
