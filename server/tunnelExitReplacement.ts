import { isIPv4 } from "node:net";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { tunnelHops, type ForwardRule, type Host, type Tunnel, type TunnelHop, type TunnelExitNode } from "../drizzle/schema";
import { hostTrafficExcluded } from "../shared/hostTrafficPolicy";
import { isReverseTunnel } from "../shared/tunnelDirection";
import * as db from "./db";
import { afterDatabaseTransactionSettled, getDatabaseKind, queryRaw } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";
import { mapWithConcurrency } from "./asyncPool";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { hashConfig } from "./configAudit";
import { getForwardProtocolSettings, isTunnelProtocolEnabled } from "./forwardProtocolSettings";
import { AGENT_FORWARDX_WIREGUARD_VERSION, isForwardXWireGuardV2 } from "./forwardXWireGuard";
import { isAgentVersionAtLeast } from "./agentRouteUtils";
import { isPortAllowedByPolicy, portPolicyFrom } from "./portPolicy";
import { reservedHostPorts, tryReserveHostPort } from "./portReservations";
import { defaultTunnelHostAddress } from "./tunnelAddressSelection";
import { getTunnelRuntimeHostStatus } from "./tunnelRuntimeStatus";

// The unit of change is one tunnel. All rules on the same listener must move
// together. Never take connection addresses or a list of affected rules from
// the client. Recompute both inside the transaction.
import { exitPair, exitBatch } from "../shared/tunnelExitReplacement";
const id = z.number().int().positive();
type Pair = z.infer<typeof exitPair>;

const checkpointKey = (tunnelId: number) => `tunnelExitRollback:${tunnelId}`;
const checkpoint = z.object({
  oldHostId: id, newHostId: id, nonce: z.string(), after: z.string(), restored: z.boolean(),
  connectHost: z.string().nullable(), hopConnectHost: z.string().nullable(),
});
type Checkpoint = z.infer<typeof checkpoint>;

function readCheckpoint(raw?: string | null) {
  if (!raw) return null;
  try { return checkpoint.parse(JSON.parse(raw)); }
  catch { throw new Error("出口回滚记录损坏，请核对备份"); }
}

async function context(input: Pair) {
  if (input.oldHostId === input.newHostId) throw new Error("新旧出口不能是同一台主机");
  const [previous, next, protocols, execution] = await Promise.all([
    db.getHostById(input.oldHostId), db.getHostById(input.newHostId), getForwardProtocolSettings(),
    import("./smartBalancing/exitExecution").then(m => m.readExitExecutionConfig()),
  ]);
  if (!previous || !next) throw new Error("新旧出口主机必须存在");
  const [source, target]: [Host, Host] = input.rollback ? [next, previous] : [previous, next];
  const occupied = await db.getUsedPortsOnHost(target.id, undefined, "both");
  const proxies = await queryRaw<{ port: number }>(`SELECT port FROM https_proxies WHERE ${q("hostId")} = ?`, [target.id]);
  for (const row of proxies) occupied.add(Number(row.port));
  for (const port of reservedHostPorts(target.id, "both")) occupied.add(port);
  return { source, target, occupied, protocols, execution, input };
}

type Context = Awaited<ReturnType<typeof context>>;
type Route = { tunnel: Tunnel; hops: TunnelHop[]; rules: ForwardRule[]; extra: boolean; grouped: boolean };

async function readRoute(tunnel: Tunnel): Promise<Route> {
  const [hops, rules, extra, grouped] = await Promise.all([
    db.getTunnelHops(tunnel.id), db.getForwardRulesByTunnel(tunnel.id),
    db.getTunnelExitNodes(tunnel.id), db.tunnelBelongsToForwardGroup(tunnel.id),
  ]);
  return { tunnel, hops, rules: (rules as ForwardRule[]).sort((a, b) => a.id - b.id), extra: extra.length > 0, grouped };
}

function revision(route: Route) {
  // Ignore heartbeat writes, runtime diagnostics and billing changes. Include
  // rule membership, endpoints, credentials (hashed) and protocol settings.
  const rules = route.rules.map(({ quotaUsedIn, quotaUsedOut, runtimeDiagnostic, isRunning, updatedAt, ...rule }) => rule);
  const { lastLatencyMs, lastTestStatus, lastTestMessage, lastTestAt, isRunning, updatedAt, ...tunnel } = route.tunnel;
  return hashConfig({ ...route, tunnel, rules });
}

function hostIdentity(host: Host) {
  return [host.id, host.agentInstallationId, host.createdAt, defaultTunnelHostAddress(host), host.tunnelEntryIp];
}

async function plan(ctx: Context, route: Route, saved: Checkpoint | null) {
  const { source, target, protocols, occupied, execution, input } = ctx;
  const { tunnel, hops, rules } = route;
  const last = hops.at(-1);
  const oldPrivate = source.tunnelEntryIp?.trim();
  const isPrivate = tunnel.networkType === "private" || !!oldPrivate && last?.connectHost === oldPrivate;
  const address = isPrivate ? target.tunnelEntryIp?.trim() : defaultTunnelHostAddress(target);
  const flags = new Set<string>();
  if (tunnel.exitHostId !== source.id || route.extra || tunnel.exitGroupId || tunnel.loadBalanceEnabled)
    flags.add("多出口或出口组请在原链路中调整");
  if (tunnel.entryGroupId || route.grouped || rules.some(rule => rule.forwardGroupId || rule.forwardGroupRuleId))
    flags.add("关联设备组或转发组，请在原组中核对成员");
  if (isReverseTunnel(tunnel)) flags.add("反向隧道需单独配置认证");
  if (execution.mode !== "off" && execution.tunnels.some(item => item.tunnelId === tunnel.id))
    flags.add("该隧道有执行中的调度策略");
  if (last && (hops.length < 3 || hops[0].hostId !== tunnel.entryHostId || last.hostId !== source.id
    || last.listenPort !== tunnel.listenPort || last.mimicPort !== tunnel.mimicPort))
    flags.add("原链路末跳不一致");
  const pathIds = last ? hops.slice(0, -1).map(hop => hop.hostId) : [tunnel.entryHostId];
  if (pathIds.includes(target.id) || pathIds.includes(source.id)) flags.add("出口与入口或中转重复");
  if (target.hostType !== "slave") flags.add("仅可替换到独立 Agent 主机");
  if (!target.isOnline || !target.agentToken || !target.agentVersion) flags.add("目标出口离线或未完成 Agent 注册");
  if (hostTrafficExcluded(target) || target.trafficShutdownTriggered) flags.add("目标出口受原流量策略限制");
  if (!address || !isIPv4(address) || /^(0|127|22[4-9]|23\d|24\d|25\d)\./.test(address))
    flags.add(isPrivate ? "目标出口缺少有效内网 IPv4" : "目标出口需要明确的 IPv4 连接地址");
  if ([tunnel.connectHost, last?.connectHost].some(value => value && value !== (isPrivate ? oldPrivate : defaultTunnelHostAddress(source))))
    flags.add("专用连接地址请在原链路中手动核对");
  if (!isTunnelProtocolEnabled(protocols, tunnel)) flags.add("隧道协议未启用");
  if (rules.some(rule => rule.pendingDelete || rule.forwardType !== "gost" || !["tcp", "udp", "both"].includes(rule.protocol)))
    flags.add("存在待删除或不兼容的规则");
  const path = await db.getHostsByIds(pathIds);
  if (path.length !== pathIds.length || path.some(h => !h.isOnline)) flags.add("入口或中转不在线");
  if (isForwardXWireGuardV2(tunnel) && [...path, target].some(h => !isAgentVersionAtLeast(h.agentVersion, AGENT_FORWARDX_WIREGUARD_VERSION)))
    flags.add("链路 Agent 不支持 ForwardX V2");
  if (tunnel.udpOverTcp && [...path, target].some(h => !h.mimicAvailable)) flags.add("Mimic 环境未就绪");
  const ports = new Set([tunnel.listenPort]);
  if (tunnel.mimicPort || isForwardXWireGuardV2(tunnel) || tunnel.udpOverTcp) ports.add(tunnel.mimicPort);
  if (tunnel.mode === "nginx_stream") {
    for (const rule of rules) if (rule.isEnabled) ports.add(Number(rule.tunnelExitPort));
  }
  const policy = portPolicyFrom(target);
  for (const port of ports) {
    if (!port || !isPortAllowedByPolicy(port, policy)) flags.add(`端口 ${port} 不在目标出口可用范围`);
    else if (occupied.has(port)) flags.add(`目标出口端口 ${port} 已占用`);
  }

  const current = revision(route);
  if (input.rollback && (!saved || saved.restored || saved.oldHostId !== input.oldHostId || saved.newHostId !== input.newHostId
    || saved.after !== current)) flags.add("原回滚点已失效，配置已变更");
  const stamp = hashConfig({ current, input, nonce: saved?.nonce, source: hostIdentity(source), target: hostIdentity(target) });
  const destination = isPrivate ? address ?? null : null;
  const connectHost = input.rollback ? saved?.connectHost ?? null : (tunnel.networkType === "private" ? destination : null);
  const hopConnectHost = input.rollback ? saved?.hopConnectHost ?? null : destination;
  if (input.rollback && [connectHost, hopConnectHost].some(value => value && value !== address))
    flags.add("原出口连接地址已改变，请手动核对");

  return {
    connectHost, hopConnectHost, pathIds,
    preview: {
      tunnelId: tunnel.id, name: tunnel.name, mode: tunnel.mode === "forwardx" ? `ForwardX ${tunnel.forwardxVersion}` : tunnel.mode,
      revision: stamp, ports: [...ports], address, blockers: [...flags],
      currentExitReady: getTunnelRuntimeHostStatus(tunnel.id, tunnel.exitHostId) ?? null,
      rules: rules.map(rule => ({ id: rule.id, name: rule.name, port: rule.sourcePort, protocol: rule.protocol,
        enabled: rule.isEnabled && tunnel.isEnabled, running: rule.isRunning })),
    },
  };
}

export async function previewExitReplacement(input: Pair) {
  const ctx = await context(input);
  const tunnels: Tunnel[] = await db.getTunnelsByHost(ctx.source.id);
  const extras: TunnelExitNode[] = await db.getTunnelExitNodesByTunnelIds(tunnels.map(t => t.id));
  const secondary = new Set(extras.filter(node => node.hostId === ctx.source.id).map(node => node.tunnelId));
  const points = await db.getSettings(tunnels.map(t => checkpointKey(t.id)));
  const rows = await mapWithConcurrency(tunnels.filter(t => t.exitHostId === ctx.source.id || secondary.has(t.id)), 3, async tunnel => {
    const saved = readCheckpoint(points[checkpointKey(tunnel.id)]);
    if (input.rollback && (saved?.restored || saved?.oldHostId !== input.oldHostId || saved.newHostId !== input.newHostId)) return null;
    return (await plan(ctx, await readRoute(tunnel), saved)).preview;
  });
  return rows.filter(row => row !== null);
}

type Refresh = (id: number, hosts: number[], reason: string, options: { urgent: boolean }) => Promise<void>;
export async function applyExitReplacement(input: z.infer<typeof exitBatch>, refresh: Refresh) {
  const { oldHostId, newHostId, rollback } = input;
  const results = [];
  for (const { tunnelId, revision: expected } of input.items) {
    // A new snapshot and short independent transaction per tunnel means a
    // conflict cannot undo others or hold the database for a complete batch.
    const result = await withKeyedTaskLock(`tunnel:${tunnelId}`, async () => {
      const result = await db.withDatabaseTransaction(async () => {
        if (getDatabaseKind() !== "sqlite") {
          await queryRaw("SELECT id FROM tunnels WHERE id = ? FOR UPDATE", [tunnelId]);
          await queryRaw(`SELECT id FROM forward_rules WHERE ${q("tunnelId")} = ? FOR UPDATE`, [tunnelId]);
        }
        const tunnel = await db.getTunnelById(tunnelId);
        if (!tunnel) return { error: "隧道不存在" };
        const ctx = await context({ oldHostId, newHostId, rollback });
        const key = checkpointKey(tunnelId);
        const route = await readRoute(tunnel);
        const change = await plan(ctx, route, readCheckpoint(await db.getSetting(key)));
        const { preview, pathIds, connectHost, hopConnectHost } = change;
        if (preview.revision !== expected) return { error: "配置已变化，请重新预览" };
        if (preview.blockers.length) return { error: preview.blockers.join("，") };
        for (const port of preview.ports) {
          const held = tryReserveHostPort(ctx.target.id, port, "both");
          if (!held) return { error: `端口 ${port} 正在分配` };
          await afterDatabaseTransactionSettled(held.release);
        }

        // No port reallocation, protocol normalization or group rewrites.
        // Persist only the two endpoint references; counters stay on rule ids.
        const last = route.hops.at(-1);
        const exitHostId = ctx.target.id;
        if (last) {
          const database = await db.getDb();
          if (!database) throw new Error("数据库不可用");
          await database.update(tunnelHops).set({ hostId: exitHostId, connectHost: hopConnectHost })
            .where(and(eq(tunnelHops.id, last.id), eq(tunnelHops.hostId, ctx.source.id)));
        }
        await db.updateTunnel(tunnelId, { exitHostId, connectHost, isRunning: false });
        await db.resetForwardRulesByTunnel(tunnelId);
        await db.clearTunnelTestSnapshot(tunnelId);
        const updated = await db.getTunnelById(tunnelId);
        if (!updated) throw new Error("隧道不存在");
        const after = revision(await readRoute(updated));
        const expectedAfter = revision({
          ...route, tunnel: { ...tunnel, exitHostId, connectHost },
          hops: route.hops.map(hop => hop.id === last?.id ? { ...hop, hostId: exitHostId, connectHost: hopConnectHost } : hop),
        });
        if (after !== expectedAfter) throw new Error("配置并发修改");
        await db.setSetting(key, JSON.stringify({
          oldHostId, newHostId, after, restored: rollback, nonce: randomUUID(), connectHost: tunnel.connectHost, hopConnectHost: last?.connectHost ?? null,
        } satisfies Checkpoint));
        return { hosts: [...pathIds, ctx.source.id, exitHostId], rules: preview.rules };
      });
      if (!result.hosts) return { ok: false, message: result.error, rules: [] };
      try {
        await refresh(tunnelId, result.hosts, rollback ? "exit-rollback" : "exit-replaced", { urgent: true });
        return { ok: true, message: "配置已保存，等待 Agent 上报", rules: result.rules };
      } catch {
        return { ok: true, message: "配置已保存，刷新通知失败，请核对 Agent", rules: result.rules };
      }
    }).catch(() => ({ ok: false, message: "操作未确认，请重新预览并核对回滚记录", rules: [] }));
    results.push({ tunnelId, ...result });
  }
  return results;
}
