import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { HTTPS_PROXY_MAX_PER_HOST, HTTPS_PROXY_MIN_AGENT, httpsProxyHost, httpsProxyName, proxyErrors, proxyPassword, proxyUsername } from "../../shared/httpsProxy";
import { protectedProcedure, router } from "../_core/trpc";
import type { Host } from "../../drizzle/schema";
import * as db from "../db";
import { executeRaw } from "../dbRuntime";
import { quoteIdentifier as q } from "../dbCompat";
import { isHostStatusOnline } from "../hostStatusNotifier";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { reserveSpecificHostPort } from "../portReservations";
import {
  checkProxy, invalidateProxyHosts, ownedProxy, proxyAgentAvailable, proxyCredentials, proxyHost, proxyHostIPv4,
  proxyKeySchema, proxyPreflight, proxyRows, sealProxyCredentials,
} from "../httpsProxyService";

const httpsProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!ctx.req.secure) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请通过 HTTPS 打开面板后执行此操作。" });
  if (ctx.impersonation) throw new TRPCError({ code: "FORBIDDEN", message: "代管会话不能操作代理凭据或服务。" });
  return next();
});
const idInput = z.object({ id: proxyKeySchema });
const credentialInput = { username: proxyUsername.optional(), password: proxyPassword.optional() };

function assertPreflight(result: Awaited<ReturnType<typeof proxyPreflight>>) {
  if (result.error || !result.publicIp) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: proxyErrors[result.error ?? "agent_unavailable"] });
  }
  return result.publicIp;
}

export const httpsProxyRouter = router({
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
      proxyRows(all ? "ORDER BY id DESC LIMIT 512" : `WHERE ${q("userId")}= ? ORDER BY id DESC LIMIT 128`, all ? [] : [ctx.user.id]),
      db.getHosts() as Promise<Host[]>,
    ]);
    const byHost = new Map(hosts.map(host => [Number(host.id), host]));
    return nodes.map(node => {
      const verified = Number(node.checkRevision) === Number(node.revision) && !!node.egressIp && !node.checkError &&
        Number(node.certificateExpiry) * 1000 > Date.now() && node.localPhase === "listening" && node.environment === "production";
      return {
        id: node.resourceKey, name: node.name, hostId: Number(node.hostId), hostName: byHost.get(Number(node.hostId))?.name ?? null,
        domain: node.domain, port: Number(node.port), publicIp: node.publicIp, environment: node.environment,
        desired: node.state, phase: verified && node.state === "enabled" ? "running" : node.localPhase ?? "queued",
        agentOnline: proxyAgentAvailable(Number(node.hostId)), canReveal: Number(node.userId) === ctx.user.id,
        certificateExpiry: node.certificateExpiry ? Number(node.certificateExpiry) : null,
        challengeMethod: node.challengeMethod, error: node.lastError, checkError: node.checkError,
        lastCheckedAt: node.lastCheckedAt ? Number(node.lastCheckedAt) : null, egressIp: verified ? node.egressIp : null,
      };
    });
  }),
  preflight: httpsProcedure.input(httpsProxyHost).mutation(({ ctx, input }) => proxyPreflight(ctx.user, input)),
  create: httpsProcedure.input(httpsProxyHost.extend({ name: httpsProxyName, ...credentialInput })).mutation(async ({ ctx, input }) => {
    return withKeyedTaskLock(`https-proxy-host:${input.hostId}`, async () => {
      const hostRows = await proxyRows(`WHERE ${q("hostId")}= ?`, [input.hostId]);
      if (hostRows.length >= HTTPS_PROXY_MAX_PER_HOST) {
        throw new TRPCError({ code: "CONFLICT", message: "该主机的 HTTPS 代理数量已达上限。" });
      }
      await proxyHost(ctx.user, input.hostId);
      const reservation = await reserveSpecificHostPort({ hostId: input.hostId, port: input.port, protocol: "tcp",
        isUsed: port => db.isPortUsedOnHost(input.hostId, port, undefined, "tcp") });
      if (!reservation) throw new TRPCError({ code: "CONFLICT", message: proxyErrors.proxy_port_reserved });
      try {
        const [existing] = await proxyRows(`WHERE ${q("domain")} = ?`, [input.domain]);
        if (existing) throw new TRPCError({ code: "CONFLICT", message: "该域名已有代理，请在原节点上继续检测或编辑。" });
        const preflight = await proxyPreflight(ctx.user, input, true);
        const publicIp = assertPreflight(preflight);
        // Serialize global domain ownership across simultaneous per-host requests.
        const id = randomBytes(16).toString("hex");
        const credential = sealProxyCredentials(id, {
          username: input.username ?? "fmx-" + randomBytes(6).toString("hex"),
          password: input.password ?? randomBytes(24).toString("base64url"),
        });
        const columns = ["resourceKey", "userId", "hostId", "name", "domain", "port", "publicIp", "credential", "environment", "challengeMethod", "allowHttp", "allowTls"];
        try {
          await executeRaw(`INSERT INTO ${q("https_proxies")} (${columns.map(q).join(",")}) VALUES (${columns.map(() => "?").join(",")})`, [
            id, ctx.user.id, input.hostId, input.name, input.domain, input.port, publicIp, credential,
            process.env.FORWARDMAX_HTTPS_PROXY_ACME === "staging" ? "staging" : "production", preflight.method, preflight.allowHttp, preflight.allowTls,
          ]);
        } catch (error) {
          if ((await proxyRows(`WHERE ${q("domain")} = ? OR (${q("hostId")}=? AND ${q("port")} = ?)`,
            [input.domain, input.hostId, input.port])).length) {
            throw new TRPCError({ code: "CONFLICT", message: "域名或监听端口已经被占用。" });
          }
          throw error;
        }
        invalidateProxyHosts();
        return { id };
      } finally { reservation.release(); }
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
          ${q("revision")}=${q("revision")}+1, ${q("localPhase")}=NULL, ${q("checkError")}=NULL, ${q("lastError")}=NULL WHERE ${q("resourceKey")}= ?`,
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
      if (state !== node.state || input.action === "restart") {
        await executeRaw(`UPDATE ${q("https_proxies")} SET ${q("state")}= ?, ${q("updatedAt")}= ?,
          ${q("revision")}=${q("revision")}+1, ${q("localPhase")}=NULL, ${q("checkError")}=NULL, ${q("lastError")}=NULL WHERE ${q("resourceKey")}= ?`,
        [state, Math.floor(Date.now() / 1000), input.id]);
      }
      return { ok: true };
    })),
  check: httpsProcedure.input(idInput).mutation(async ({ ctx, input }) => {
    const node = await ownedProxy(ctx.user, input.id);
    await proxyHost(ctx.user, Number(node.hostId));
    if (node.state !== "enabled" || node.localPhase !== "listening") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请等待代理监听并部署证书后再检测。" });
    }
    return checkProxy(node);
  }),
});
