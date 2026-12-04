import * as db from "./db";
import type { Host } from "../drizzle/schema";
import type { ProxyNode } from "./httpsProxyService";
import { isHostStatusOnline } from "./hostStatusNotifier";

export type ProbeService = NonNullable<Awaited<ReturnType<typeof db.getHostProbeServiceById>>>;

export function appliesToProxy(service: ProbeService, node: Pick<ProxyNode, "publicIp" | "port" | "hostId">) {
  return service.isEnabled && service.method === "tcping" && service.hostScope === "specific" &&
    service.hostIds.length === 1 && Number(service.hostIds[0]) !== Number(node.hostId) &&
    service.targetIp === node.publicIp && Number(service.targetPort) === Number(node.port);
}

export async function proxyDomesticViews(nodes: ProxyNode[], hosts: Map<number, Host>, now = Date.now()) {
  const scoped = nodes.filter(node => node.domesticProbeId);
  if (!scoped.length) return new Map<string, { status: string; observer: string | null; at: number | null }>();
  const services = (await db.getHostProbeServices()) as ProbeService[];
  const byId = new Map(services.map(service => [Number(service.id), service]));
  const byHost = new Map<number, number[]>();
  for (const node of scoped) {
    const service = byId.get(Number(node.domesticProbeId));
    if (!service || !appliesToProxy(service, node)) continue;
    const hostId = Number(service.hostIds[0]);
    const entries = byHost.get(hostId) ?? [];
    entries.push(service.id);
    byHost.set(hostId, entries);
  }
  const latest = new Map(await Promise.all([...byHost].map(async ([hostId, ids]) => [hostId, await db.getLatestHostProbeServiceStats(ids, hostId)] as const)));
  return new Map(scoped.map(node => {
    const service = byId.get(Number(node.domesticProbeId));
    if (!service || !appliesToProxy(service, node)) return [node.resourceKey, { status: "unavailable", observer: null, at: null }];
    const hostId = Number(service.hostIds[0]);
    const host = hosts.get(hostId);
    const sample = latest.get(hostId)?.get(service.id);
    const observedAt = sample ? new Date(sample.recordedAt).getTime() : 0;
    const updatedAt = service.updatedAt ? new Date(service.updatedAt).getTime() : 0;
    const valid = observedAt > Math.max(Number(node.domesticProbeAssignedAt) * 1000, updatedAt) &&
      now - observedAt < Math.max(180, Number(service.intervalSeconds) * 2 + 30) * 1000;
    const status = host && isHostStatusOnline(host) ? valid ? sample.isTimeout ? "abnormal" : "ok" : "unchecked" : "observer_offline";
    return [node.resourceKey, { status, observer: host?.name ?? null, at: valid ? Math.floor(observedAt / 1000) : null }];
  }));
}
