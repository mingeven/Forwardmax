import { z } from "zod";
import { monitoringFreshnessMs, monitoringMbps } from "../shared/monitoring";

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const name = z.string().regex(/^[\w.:-]{1,96}$/);
const nicSchema = z.object({ name, rx: count, tx: count, drops: count, errors: count });
const ruleSchema = z.object({
  id: z.number().int().positive(), rx: count, tx: count,
  source: z.enum(["gost-native-v1", "guard-native-v1"]),
  epoch: z.string().regex(/^[a-f0-9]{64}$/),
  currentTCP: count.optional(), currentUDP: count.optional(), errorsTotal: count.optional(),
});
const payloadSchema = z.object({
  process: z.string().regex(/^[\w.:-]{1,192}$/),
  tick: count, startedAt: count, sampledAt: count,
  defaultInterface: name.optional(),
  interfaces: z.array(nicSchema).max(32),
  rules: z.array(ruleSchema).max(512),
  tcp: z.object({ current: count, retransmits: count, failed: count }).optional(),
});

type Counter = { rx: number; tx: number };
type Rate = {
  at: number; intervalMs: number; rx: number; tx: number;
  bytesRx: number; bytesTx: number;
};
type Series<T extends Counter> = {
  latest: T; epoch: string; tick: number; at: number; points: Rate[];
  burst?: { direction: "rx" | "tx"; value: number; baseline: number; since: number };
  observation?: { direction: "rx" | "tx"; at: number };
  cooldownUntil?: number;
};
type Host = { process: string; startedAt: number; tick: number; at: number; clockBase: number; collectedAt: number; defaultInterface?: string; tcp?: z.infer<typeof payloadSchema>["tcp"] };
export type MonitoringSampleStatus = "fresh" | "stale" | "missing" | "baseline" | "unsupported" | "offline";

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

export class MonitoringLive {
  private readonly hosts = new Map<number, Host>();
  private readonly rules = new Map<string, Series<z.infer<typeof ruleSchema>>>();
  private readonly interfaces = new Map<string, Series<z.infer<typeof nicSchema>>>();
  private readonly leases = new Map<number, number>();
  constructor(private readonly now = Date.now) {}

  watch(hostIds: number[]) {
    const until = this.now() + 20_000;
    for (const id of hostIds) setBounded(this.leases, id, until, 1024);
  }

  watching(hostId: number) {
    return (this.leases.get(hostId) ?? 0) > this.now();
  }

  record(hostId: number, raw: unknown) {
    const parsed = payloadSchema.safeParse(raw);
    if (!parsed.success || !Number.isSafeInteger(hostId) || hostId <= 0) return false;
    const report = parsed.data;
    const prior = this.hosts.get(hostId);
    const now = this.now();
    const sameProcess = prior?.process === report.process;
    if (prior && (sameProcess ? report.tick <= prior.tick : report.startedAt <= prior.startedAt
      && now - prior.at <= monitoringFreshnessMs * 2)) return false;
    if (new Set(report.rules.map(row => row.id)).size !== report.rules.length
      || new Set(report.interfaces.map(row => row.name)).size !== report.interfaces.length) return false;
    // Anchor the Agent monotonic tick to our earliest observed arrival.
    // Wall-clock offset is irrelevant, and a delayed arrival cannot look fresh.
    const clockBase = Math.min(sameProcess && prior ? prior.clockBase : Infinity, now - report.tick);
    const at = clockBase + report.tick;
    const host = { process: report.process, startedAt: report.startedAt, tick: report.tick, at,
      clockBase, collectedAt: report.sampledAt,
      defaultInterface: report.defaultInterface, tcp: report.tcp };
    setBounded(this.hosts, hostId, host, 1024);
    for (const row of report.rules) this.store(this.rules, `${hostId}:${row.id}`, row, `${report.process}:${row.source}:${row.epoch}`, host, 4096, true);
    for (const row of report.interfaces) this.store(this.interfaces, `${hostId}:${row.name}`, row, report.process, host, 4096);
    return true;
  }

  private store<T extends Counter>(map: Map<string, Series<T>>, key: string, row: T, epoch: string, host: Host, limit: number, detect = false) {
    const prior = map.get(key);
    const intervalMs = host.tick - (prior?.tick ?? host.tick);
    const contiguous = prior && prior.epoch === epoch && intervalMs >= 500 && intervalMs <= monitoringFreshnessMs
      && host.at - prior.at <= monitoringFreshnessMs && row.rx >= prior.latest.rx && row.tx >= prior.latest.tx;
    const entry: Series<T> = { latest: row, epoch, tick: host.tick, at: host.at, points: contiguous ? prior.points : [] };
    if (contiguous) {
      const point = {
        at: host.at, intervalMs, rx: monitoringMbps(row.rx - prior.latest.rx, intervalMs),
        tx: monitoringMbps(row.tx - prior.latest.tx, intervalMs), bytesRx: row.rx - prior.latest.rx, bytesTx: row.tx - prior.latest.tx,
      };
      entry.points = prior.points.filter(sample => point.at - sample.at <= 70_000).slice(-34);
      if (detect) this.detectBurst(entry, prior, point);
      entry.points.push(point);
    }
    setBounded(map, key, entry, limit);
  }

  private detectBurst<T extends Counter>(entry: Series<T>, prior: Series<T>, point: Rate) {
    const comparison = entry.points.filter(sample => point.at - sample.at >= 5_000 && point.at - sample.at <= 65_000);
    const window = [...entry.points.filter(sample => point.at - sample.at < 5_000), point];
    const baseline = (direction: "rx" | "tx") => {
      const values = comparison.map(sample => sample[direction]).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)] ?? 0;
    };
    const weight = window.reduce((sum, sample) => sum + sample.intervalMs, 0);
    const average = (direction: "rx" | "tx") => window.reduce((sum, sample) => sum + sample[direction] * sample.intervalMs, 0) / weight;
    entry.cooldownUntil = prior.cooldownUntil;
    if (prior.burst) {
      const value = average(prior.burst.direction);
      if (value > prior.burst.baseline + 1) entry.burst = { ...prior.burst, value };
      else entry.cooldownUntil = point.at + 30_000;
      return;
    }
    if (comparison.length < 3 || (prior.cooldownUntil ?? 0) > point.at) return;
    const candidates = (["rx", "tx"] as const).map(direction => ({ direction, value: average(direction), baseline: baseline(direction) }))
      .filter(item => item.value - item.baseline >= 3 && item.value >= item.baseline * 1.4)
      .sort((a, b) => (b.value - b.baseline) - (a.value - a.baseline));
    const candidate = candidates[0];
    if (!candidate) return;
    entry.observation = prior.observation?.direction === candidate.direction ? prior.observation : { direction: candidate.direction, at: point.at };
    if (point.at - entry.observation.at >= 2_000) entry.burst = { ...candidate, since: entry.observation.at };
  }

  private view<T extends Counter>(host: Host | undefined, entry: Series<T> | undefined) {
    const current = !!entry && !!host && entry.tick === host.tick && entry.at === host.at;
    const stale = !!entry && this.now() - entry.at > monitoringFreshnessMs;
    const status: MonitoringSampleStatus = stale ? "stale" : !current ? "missing" : entry.points.length ? "fresh" : "baseline";
    return {
      status, latest: entry?.latest ?? null, at: entry?.at ?? null,
      collectedAt: current ? host.collectedAt : null,
      rate: status === "fresh" ? entry!.points.at(-1)! : null,
      points: entry?.points ?? [], burst: status === "fresh" ? entry?.burst ?? null : null,
    };
  }

  rule(hostId: number, ruleId: number) {
    return this.view(this.hosts.get(hostId), this.rules.get(`${hostId}:${ruleId}`));
  }

  host(hostId: number, interfaceName?: string | null) {
    const host = this.hosts.get(hostId);
    const networkInterface = interfaceName || host?.defaultInterface || null;
    return {
      ...this.view(host, networkInterface ? this.interfaces.get(`${hostId}:${networkInterface}`) : undefined),
      interface: networkInterface, tcp: host && this.now() - host.at <= monitoringFreshnessMs ? host.tcp ?? null : null,
    };
  }
}

export const monitoringLive = new MonitoringLive();
