import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Host } from "../../drizzle/schema";
import { httpsProxyDomain, httpsProxyName } from "../../shared/httpsProxy";
import { REALITY_MAX_RULES, REALITY_MIN_AGENT, REALITY_XRAY_VERSION, vlessRealityURL } from "../../shared/reality";
import { protectedProcedure, router } from "../_core/trpc";
import { getBundledAgentAssetPath, REALITY_ASSET_NAMES } from "../agentAssets";
import * as db from "../db";
import { quoteIdentifier as q } from "../dbCompat";
import { executeRaw } from "../dbRuntime";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { publicProxyIPv4 } from "../httpsProxyProbe";
import { proxyHostIPv4 } from "../httpsProxyService";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { requirePlatformAdministrator } from "../platformAdministrator";
import { isPortAllowedByPolicy, portPolicyFrom } from "../portPolicy";
import { reserveSpecificHostPort } from "../portReservations";
import { createRealityCredential, realityAgentAvailable, realityCredential, realityKey, realityView, resources, rules } from "../realityService";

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
const ruleInput = z.object({ name: httpsProxyName, port, targetIP: ipv4, targetPort: port });

async function hostConfig(hostId: number, online: boolean) {
  const host = await db.getHostById(hostId) as Host | undefined;
  const publicIp = host && proxyHostIPv4(host);
  if (!host || !publicIp) throw new TRPCError({ code: "BAD_REQUEST", message: "请选择具备公网 IPv4 的受管主机。" });
  if (online && (!isHostStatusOnline(host) || !realityAgentAvailable(hostId))) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: `请让节点通过 HTTPS 上线并升级至支持版本 Agent ${REALITY_MIN_AGENT}。` });
  }
  return { host, publicIp };
}

function bundled() {
  return REALITY_ASSET_NAMES.every(asset => getBundledAgentAssetPath(REALITY_XRAY_VERSION, asset));
}

async function ownedRule(ruleKey: string, userId: number) {
  const [rule] = await rules(`WHERE ${q("ruleKey")} = ? AND ${q("userId")} = ?`, [ruleKey, userId]);
  if (!rule) throw new TRPCError({ code: "NOT_FOUND", message: "规则不存在。" });
  return rule;
}

function hostAllowsReality(host: Host) {
  return !host.blockTls && !host.blockHttp && !host.blockSocks;
}

async function reservedPort<T>(host: Host, port: number, work: () => Promise<T>) {
  if (!isPortAllowedByPolicy(port, portPolicyFrom(host)) || !hostAllowsReality(host)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "主机策略不允许使用此 TCP 端口。" });
  }
  const reservation = await reserveSpecificHostPort({
    hostId: Number(host.id), port, protocol: "tcp", isUsed: candidate => db.isPortUsedOnHost(Number(host.id), candidate, undefined, "tcp"),
  });
  if (!reservation) throw new TRPCError({ code: "CONFLICT", message: "该主机的 TCP 监听端口已被占用。" });
  try { return await work(); } finally { reservation.release(); }
}

function differentTarget(target: string, ingress: string) {
  if (target === ingress) throw new TRPCError({ code: "BAD_REQUEST", message: "目标 IPv4 不能是入口主机自身。" });
}

export const realityRouter = router({
  listResources: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.impersonation) return [];
    const rows = await resources(`WHERE ${q("userId")} = ? ORDER BY id DESC`, [ctx.user.id]);
    return rows.map(row => ({ ...row, available: realityAgentAvailable(Number(row.hostId)), xrayVersion: REALITY_XRAY_VERSION }));
  }),
  hosts: protectedProcedure.query(async ({ ctx }) => {
    await requirePlatformAdministrator(ctx.user, ctx.impersonation);
    const hosts = await db.getHosts() as Host[];
    return { bundled: bundled(), minimumAgent: REALITY_MIN_AGENT, hosts: hosts.filter(host => proxyHostIPv4(host))
      .map(host => ({ id: Number(host.id), name: host.name, address: proxyHostIPv4(host),
        available: isHostStatusOnline(host) && realityAgentAvailable(Number(host.id)) })) };
  }),
  createResource: provision.input(z.object({
    name: httpsProxyName, hostId: id, coverIP: ipv4, serverName: httpsProxyDomain, rateMbps: z.number().min(0).max(10000),
  })).mutation(({ ctx, input }) => withKeyedTaskLock(`https-proxy-host:${input.hostId}`, async () => {
    const { host, publicIp } = await hostConfig(input.hostId, true);
    if (!hostAllowsReality(host)) throw new TRPCError({ code: "FORBIDDEN", message: "主机启用了协议过滤，不能创建 VLESS 资源。" });
    differentTarget(input.coverIP, publicIp);
    if (!bundled()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "当前主控镜像缺少双架构 Xray 工件。" });
    const existing = await resources(`WHERE ${q("hostId")} = ?`, [input.hostId]);
    if (existing.length >= REALITY_MAX_RULES) throw new TRPCError({ code: "CONFLICT", message: "该主机的资源数量已达上限。" });
    await executeRaw(`INSERT INTO ${q("reality_resources")} (${["userId", "hostId", "name", "coverIP", "serverName", "rateMbps"].map(q).join(", ")})
      VALUES (?, ?, ?, ?, ?, ?)`, [ctx.user.id, input.hostId, input.name, input.coverIP, input.serverName, input.rateMbps]);
    return { ok: true };
  })),
  deleteResource: provision.input(z.object({ id })).mutation(async ({ ctx, input }) => {
    const [resource] = await resources(`WHERE ${q("id")} = ? AND ${q("userId")} = ?`, [input.id, ctx.user.id]);
    if (!resource) throw new TRPCError({ code: "NOT_FOUND" });
    return withKeyedTaskLock(`https-proxy-host:${resource.hostId}`, async () => {
      if ((await rules(`WHERE ${q("resourceId")} = ? LIMIT 1`, [input.id])).length) {
        throw new TRPCError({ code: "CONFLICT", message: "请先删除此资源关联的转发规则，并等待节点确认。" });
      }
      await executeRaw(`DELETE FROM ${q("reality_resources")} WHERE ${q("id")} = ? AND ${q("userId")} = ?`, [input.id, ctx.user.id]);
      return { ok: true };
    });
  }),
  listRules: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.impersonation) return [];
    const rows = await rules(`WHERE ${q("userId")} = ? ORDER BY id DESC`, [ctx.user.id]);
    return rows.map((row) => ({
      id: row.ruleKey, name: row.name, hostId: Number(row.hostId), resourceId: Number(row.resourceId),
      publicIp: row.publicIp, port: Number(row.port), targetIP: row.targetIP, targetPort: Number(row.targetPort),
      state: row.state, ...realityView(row),
    }));
  }),
  createRule: provision.input(ruleInput.extend({ resourceId: id })).mutation(async ({ ctx, input }) => {
    const resourceCondition = `WHERE ${q("id")} = ? AND ${q("userId")} = ?`;
    const [resource] = await resources(resourceCondition, [input.resourceId, ctx.user.id]);
    if (!resource) throw new TRPCError({ code: "NOT_FOUND", message: "转发资源不存在。" });
    return withKeyedTaskLock(`https-proxy-host:${resource.hostId}`, async () => {
      if (!(await resources(resourceCondition, [input.resourceId, ctx.user.id])).length) throw new TRPCError({ code: "NOT_FOUND" });
      const hostId = Number(resource.hostId);
      const { host, publicIp } = await hostConfig(hostId, true);
      differentTarget(input.targetIP, publicIp);
      if ((await rules(`WHERE ${q("hostId")} = ?`, [hostId])).length >= REALITY_MAX_RULES) {
        throw new TRPCError({ code: "CONFLICT", message: "该主机的 VLESS 规则数量已达上限。" });
      }
      const ruleKey = randomBytes(16).toString("hex");
      return reservedPort(host, input.port, async () => {
        const columns = ["ruleKey", "userId", "hostId", "resourceId", "publicIp", "name", "port", "targetIP", "targetPort", "state", "credential"];
        await executeRaw(`INSERT INTO ${q("reality_rules")} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          [ruleKey, ctx.user.id, hostId, input.resourceId, publicIp, input.name, input.port, input.targetIP, input.targetPort, "enabled", createRealityCredential(ruleKey)]);
        return { id: ruleKey };
      });
    });
  }),
  updateRule: provision.input(ruleInput.merge(idInput)).mutation(async ({ ctx, input }) => {
    const first = await ownedRule(input.id, ctx.user.id);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const row = await ownedRule(input.id, ctx.user.id);
      if (row.state === "delete") throw new TRPCError({ code: "CONFLICT", message: "规则正在删除。" });
      const { host, publicIp } = await hostConfig(Number(row.hostId), true);
      differentTarget(input.targetIP, publicIp);
      const portChanged = Number(row.port) !== input.port;
      const runtimeChanged = row.targetIP !== input.targetIP || Number(row.targetPort) !== input.targetPort || portChanged;
      if (portChanged && (row.state !== "stopped" || realityView(row).phase !== "stopped")) {
        throw new TRPCError({ code: "CONFLICT", message: "请先停止规则，待 Agent 确认后再修改监听端口。" });
      }
      const update = async () => {
        await executeRaw(`UPDATE ${q("reality_rules")} SET ${q("name")} = ?, ${q("port")} = ?, ${q("targetIP")} = ?,
          ${q("targetPort")} = ?, ${q("revision")} = ? WHERE ${q("ruleKey")} = ?`,
          [input.name, input.port, input.targetIP, input.targetPort, Number(row.revision) + Number(runtimeChanged), row.ruleKey]);
        return { ok: true };
      };
      return portChanged ? reservedPort(host, input.port, update) : update();
    });
  }),
  changeRule: provision.input(idInput.extend({
    action: z.enum(["enable", "stop", "delete", "rotate", "retry"]),
  })).mutation(async ({ ctx, input }) => {
    const first = await ownedRule(input.id, ctx.user.id);
    return withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
      const rule = await ownedRule(input.id, ctx.user.id);
      if (rule.state === "delete") throw new TRPCError({ code: "CONFLICT", message: "规则正在删除。" });
      if (input.action === "enable" || input.action === "retry") {
        const { host, publicIp } = await hostConfig(Number(rule.hostId), true);
        if (rule.publicIp !== publicIp) throw new TRPCError({ code: "CONFLICT", message: "主机公网 IPv4 已变更，请停止并重建此规则。" });
        if (!hostAllowsReality(host) || !isPortAllowedByPolicy(Number(rule.port), portPolicyFrom(host))) throw new TRPCError({ code: "FORBIDDEN", message: "主机当前不允许此监听端口。" });
      }
      const state = input.action === "enable" ? "enabled" : input.action === "stop" ? "stopped" :
        input.action === "delete" ? "delete" : rule.state;
      const credential = input.action === "rotate" ? createRealityCredential(rule.ruleKey) : rule.credential;
      await executeRaw(`UPDATE ${q("reality_rules")} SET ${q("state")} = ?, ${q("revision")} = ?, ${q("credential")} = ?
        WHERE ${q("ruleKey")} = ?`, [state, Number(rule.revision) + 1, credential, rule.ruleKey]);
      return { ok: true };
    });
  }),
  connection: https.input(idInput).mutation(async ({ ctx, input }) => {
    const rule = await ownedRule(input.id, ctx.user.id);
    if (rule.state !== "enabled" || realityView(rule).phase !== "running") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请等待规则通过实际连接检测。" });
    }
    const [resource] = await resources(`WHERE ${q("id")} = ? AND ${q("userId")} = ?`, [rule.resourceId, ctx.user.id]);
    if (!resource) throw new TRPCError({ code: "NOT_FOUND" });
    const { uuid, publicKey, shortID } = realityCredential(rule);
    ctx.res.setHeader?.("Cache-Control", "no-store");
    return { uuid, publicKey, shortID, address: rule.publicIp, port: Number(rule.port), serverName: resource.serverName,
      url: vlessRealityURL({ name: rule.name, publicIp: rule.publicIp, port: Number(rule.port), serverName: resource.serverName, uuid, publicKey, shortID }) };
  }),
});
