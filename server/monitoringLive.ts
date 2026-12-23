import { z } from "zod";
import { AGENT_TRAFFIC_REPORT_STEADY_SECONDS } from "./agentHeartbeatGate";
import { monitoringFreshnessMs, monitoringMbps } from "../shared/monitoring";

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const name = z.string().regex(/^[\w.:-]{1,96}$/);
const nicSchema = z.object({ name, rx: count, tx: count, drops: count, errors: count, identity: z.string().regex(/^\d{1,12}$/).optional() });
const protocolCounter = z.object({
  rx: count, tx: count, packetsIn: count.optional(), packetsOut: count.optional(), errors: count.optional(),
});
const protocolFields = { tcp: protocolCounter.optional(), udp: protocolCounter.optional() };
const ruleSchema = z.object({
  ...protocolFields,
  id: z.number().int().positive(), rx: count, tx: count,
  source: z.enum(["gost-native-v1", "guard-native-v1", "fxp-entry-v1"]),
  epoch: z.string().regex(/^[a-f0-9]{64}$/),
  currentTCP: count.optional(), errorsTotal: count.optional(),
  udpAssociations: count.optional(),
  failures: count.optional(),
  tcpPeers: z.array(z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/)).max(16).optional(),
  clientTCP: z.object({
    sockets: count, sendQueueBytes: count, rttMs: z.number().finite().min(0).max(120_000).optional(),
    retransmits: count.optional(),
  }).optional(),
});
const kernelRuleSchema = ruleSchema.pick({ id: true, rx: true, tx: true, epoch: true }).extend({
  ...protocolFields,
  source: z.enum(["native-nft-v1", "iptables-v1", "process-nft-v1", "process-iptables-v1"]),
});
const kernelBatchSchema = z.object({ tick: count, rules: z.array(kernelRuleSchema).max(512) });
// Kernel live data reuses the existing accounting snapshot. Its steady
// window is longer than that of native listener samples, with separate
// slack for collection and authenticated delivery.
const kernelFreshnessMs = AGENT_TRAFFIC_REPORT_STEADY_SECONDS * 1000 + 15_000;
const payloadSchema = z.object({
  process: z.string().regex(/^[\w.:-]{1,192}$/),
  tick: count, startedAt: count, sampledAt: count,
  active: z.boolean().optional(),
  defaultInterface: name.optional(),
  interfaces: z.array(nicSchema).max(32),
  rules: z.array(ruleSchema).max(512),
  kernelRules: z.unknown().optional(),
  tcp: z.object({ current: count, retransmits: count, failed: count }).optional(),
});

const interfaceBatchSchema = payloadSchema.pick({ process: true, startedAt: true }).extend({
  sentTick: count,
  samples: z.array(z.object({ tick: count, defaultInterface: name.optional(), interfaces: payloadSchema.shape.interfaces })).min(1).max(3),
});

type Counter = { rx: number; tx: number };
type ProtocolSample = Counter & { tcp?: Counter; udp?: Counter };
type ProtocolRate = Counter & { bytesRx: number; bytesTx: number };
export type Rate = {
  tcp?: ProtocolRate; udp?: ProtocolRate;
  at: number; intervalMs: number; rx: number; tx: number;
  bytesRx: number; bytesTx: number;
  rttMs?: number;
};
// An older Agent may supply only the aggregate. Never infer a missing
// protocol from the panel configuration or from an active socket.
function splitRate(row: ProtocolSample, prior: ProtocolSample, interval: number) {
  const complete = (sample: ProtocolSample) => (sample.tcp || sample.udp)
    && (sample.tcp?.rx ?? 0) + (sample.udp?.rx ?? 0) === sample.rx
    && (sample.tcp?.tx ?? 0) + (sample.udp?.tx ?? 0) === sample.tx;
  if (!complete(row) || !complete(prior)) return {};
  const rates: Pick<Rate, "tcp" | "udp"> = {};
  for (const kind of ["tcp", "udp"] as const) {
    const next = row[kind], last = prior[kind];
    if (!next && !last) continue;
    if (!next || !last || next.rx < last.rx || next.tx < last.tx) return {};
    const bytesRx = next.rx - last.rx, bytesTx = next.tx - last.tx;
    rates[kind] = { bytesRx, bytesTx, rx: monitoringMbps(bytesRx, interval), tx: monitoringMbps(bytesTx, interval) };
  }
  return rates;
}

type Drop = { since: number; baseline: number; value: number; tcpMbps?: number; kind: "udp_drop" | "traffic_drop" | "session_idle" };
type Burst = { direction: "rx" | "tx"; value: number; baseline: number; since: number; onset: "new_traffic" | "growth" };
type Congestion = { since: number; signals: string[]; interfaceErrors?: number };
type Detection = {
  hostId: number; instanceId: number; at: number;
  type: "bandwidth_burst" | "bandwidth_recovered" | "tcp_congestion" | "tcp_recovered" | Drop["kind"] | "traffic_restored";
  details: Burst | Congestion | Drop;
};
type Series<T extends Counter> = {
  latest: T; epoch: string; tick: number; at: number; points: Rate[];
  drop?: Drop;
  dropSince?: Drop;
  dropRecovery?: number;
  dropCooldown?: number;
  burst?: Burst;
  warning?: Burst;
  cooldownUntil?: number;
  baselineFrom?: number;
  congestion?: Congestion;
  congestionWarning?: Congestion;
  confirmableCongestionWarning?: boolean;
  congestionCooldownUntil?: number;
  consecutiveHealthy?: number;
};
type Host = { process: string; startedAt: number; tick: number; at: number; clockBase: number; collectedAt: number; active: boolean; defaultInterface?: string; tcp?: z.infer<typeof payloadSchema>["tcp"] };
export type MonitoringSampleStatus = "fresh" | "stale" | "missing" | "baseline" | "unsupported" | "offline";

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

export class MonitoringLive {
  private readonly hosts = new Map<number, Host>();
  private readonly rules = new Map<string, Series<z.infer<typeof ruleSchema>>>();
  private readonly kernelRules = new Map<string, Series<z.infer<typeof kernelRuleSchema>>>();
  private readonly kernelHosts = new Map<number, Host>();
  private readonly interfaces = new Map<string, Series<z.infer<typeof nicSchema>>>();
  private readonly networkHosts = new Map<number, Host>();
  private readonly networkInterfaces = new Map<string, Series<z.infer<typeof nicSchema>>>();
  private readonly detections = new Map<number, Detection>();
  private eventId = 0;
  constructor(private readonly now = Date.now) {}

  active(hostId: number) {
    const host = this.hosts.get(hostId);
    return !!host?.active && this.now() - host.at <= monitoringFreshnessMs;
  }

  pending(limit = 32) {
    return Array.from(this.detections.entries()).slice(0, limit);
  }

  acknowledge(ids: number[]) {
    for (const id of ids) this.detections.delete(id);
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
      clockBase, collectedAt: report.sampledAt, active: report.active ?? report.rules.length > 0,
      defaultInterface: report.defaultInterface, tcp: report.tcp };
    setBounded(this.hosts, hostId, host, 1024);
    const mainNIC = report.interfaces.find(row => row.name === report.defaultInterface);
    const previousNIC = mainNIC ? this.interfaces.get(`${hostId}:${mainNIC.name}`) : undefined;
    const interfaceErrors = mainNIC && previousNIC?.epoch === report.process && mainNIC.errors >= previousNIC.latest.errors
      ? mainNIC.errors - previousNIC.latest.errors : undefined;
    for (const row of report.rules) {
      const key = `${hostId}:${row.id}`;
      this.store(this.rules, key, row, `${report.process}:${row.source}:${row.epoch}`, host, 4096,
        (entry, previous, point) => this.detectRule(hostId, entry, previous, point, interfaceErrors));
    }
    const kernel = kernelBatchSchema.safeParse(report.kernelRules);
    if (kernel.success) {
      const { tick, rules } = kernel.data;
      const previous = this.kernelHosts.get(hostId);
      if (tick <= report.tick && report.tick - tick <= kernelFreshnessMs
        && (!previous || previous.process !== host.process || tick > previous.tick)
        && new Set(rules.map(row => row.id)).size === rules.length) {
        const observed = { ...host, tick, at: clockBase + tick, collectedAt: report.startedAt + tick };
        setBounded(this.kernelHosts, hostId, observed, 1024);
        for (const row of rules) {
          const key = `${hostId}:${row.id}`;
          if (previous && this.kernelRules.get(key)?.tick !== previous.tick) this.kernelRules.delete(key);
          this.store(this.kernelRules, key, row,
            `${host.process}:${row.source}:${row.epoch}`, observed, 4096,
            (entry, prior, point) => this.detectDrop(entry, prior, point, (type, details) =>
              setBounded(this.detections, ++this.eventId, { type, details, at: point.at, hostId, instanceId: row.id }, 1024)),
            35, kernelFreshnessMs);
        }
      }
    }
    for (const row of report.interfaces) this.store(this.interfaces, `${hostId}:${row.name}`, row, report.process, host, 4096);
    return true;
  }

  recordHostInterfaces(hostId: number, raw: unknown) {
    const parsed = interfaceBatchSchema.safeParse(raw);
    if (!parsed.success || !Number.isSafeInteger(hostId) || hostId <= 0) return false;
    const { process, startedAt, sentTick, samples } = parsed.data;
    const now = this.now();
    const prior = this.networkHosts.get(hostId);
    if (prior && process !== prior.process && startedAt <= prior.startedAt && now - prior.at <= 24_000) return false;
    if (samples.some((sample, index) => sample.tick > sentTick || sentTick - sample.tick > 5_000
      || (index > 0 && sample.tick <= samples[index - 1].tick)
      || new Set(sample.interfaces.map(row => row.name)).size !== sample.interfaces.length)) return false;
    const sameProcess = prior?.process === process;
    const clockBase = Math.min(sameProcess ? prior.clockBase : Infinity, now - sentTick);
    let accepted = false;
    for (const sample of samples) {
      if (sameProcess && sample.tick <= prior.tick) continue;
      const at = clockBase + sample.tick;
      const host: Host = {
        process, startedAt, tick: sample.tick, at, clockBase, collectedAt: startedAt + sample.tick, active: false,
        defaultInterface: sample.defaultInterface,
      };
      for (const row of sample.interfaces) this.store(
        this.networkInterfaces, `${hostId}:${row.name}`, row, `${process}:${row.identity ?? ""}`, host, 4096, undefined, 70,
      );
      setBounded(this.networkHosts, hostId, host, 1024);
      accepted = true;
    }
    return accepted;
  }

  private store<T extends Counter>(map: Map<string, Series<T>>, key: string, row: T, epoch: string, host: Host, limit: number,
    detect?: (entry: Series<T>, prior: Series<T>, point: Rate) => void, windowSize = 35, freshnessMs = monitoringFreshnessMs) {
    const prior = map.get(key);
    const intervalMs = host.tick - (prior?.tick ?? host.tick);
    const contiguous = prior && prior.epoch === epoch && intervalMs >= 500 && intervalMs <= freshnessMs
      && host.at - prior.at <= freshnessMs && row.rx >= prior.latest.rx && row.tx >= prior.latest.tx;
    const entry: Series<T> = { latest: row, epoch, tick: host.tick, at: host.at, points: contiguous ? prior.points : [] };
    if (contiguous) {
      const point: Rate = {
        ...splitRate(row, prior.latest, intervalMs),
        at: host.at, intervalMs, rx: monitoringMbps(row.rx - prior.latest.rx, intervalMs),
        tx: monitoringMbps(row.tx - prior.latest.tx, intervalMs), bytesRx: row.rx - prior.latest.rx, bytesTx: row.tx - prior.latest.tx,
      };
      entry.points = prior.points.filter(sample => point.at - sample.at <= Math.max(70_000, 8 * freshnessMs)).slice(1 - windowSize);
      detect?.(entry, prior, point);
      entry.points.push(point);
    }
    setBounded(map, key, entry, limit);
  }

  private detectRule(hostId: number, entry: Series<z.infer<typeof ruleSchema>>, prior: Series<z.infer<typeof ruleSchema>>, point: Rate, interfaceErrors?: number) {
    const emit = (type: Detection["type"], details: Detection["details"]) =>
      setBounded(this.detections, ++this.eventId, { type, details, at: point.at, hostId, instanceId: entry.latest.id }, 1024);
    this.detectBurst(entry, prior, point, emit);
    this.detectCongestion(entry, prior, point, emit, interfaceErrors);
    this.detectDrop(entry, prior, point, emit);
  }

  private detectDrop<T extends Counter & { currentTCP?: number; udpAssociations?: number }>(entry: Series<T>, prior: Series<T>, point: Rate,
    emit: (type: Detection["type"], details: Drop) => void) {
    entry.dropCooldown = prior.dropCooldown;
    if (point.at < (prior.dropCooldown ?? 0)) return;
    const sum = (value: Counter) => value.rx + value.tx;
    const traffic = sum(point);
    const udp = point.udp && sum(point.udp);
    const active = (entry.latest.currentTCP ?? 0) + (entry.latest.udpAssociations ?? 0) > 0;
    if (prior.drop) {
      const value = prior.drop.kind === "udp_drop" ? udp : traffic;
      if (value === undefined) return;
      const recovered = prior.drop.kind === "session_idle" ? value > 0 : value >= prior.drop.baseline * 0.7;
      entry.dropRecovery = recovered ? (prior.dropRecovery ?? 0) + 1 : 0;
      if (entry.dropRecovery >= 3) {
        emit("traffic_restored", { ...prior.drop, value });
        entry.dropCooldown = point.at + 30_000;
      } else if (active || traffic > 0 || prior.drop.kind !== "session_idle") {
        entry.drop = { ...prior.drop, value };
      }
      return;
    }
    const base = entry.points.filter(p => point.at - p.at >= 4000 && point.at - p.at <= Math.max(30000, point.intervalMs * 8));
    const median = (values: number[]) => values.length >= 5 ? values.sort((a,b) => a-b)[Math.floor(values.length / 2)] : 0;
    const udpBase = median(base.flatMap(p => p.udp ? [sum(p.udp)] : []));
    const totalBase = median(base.map(sum));
    let drop: Drop | undefined;
    if (udp !== undefined && udpBase >= 1 && udp < udpBase * 0.3) {
      drop = { kind: "udp_drop", since: point.at, value: udp, baseline: udpBase, tcpMbps: point.tcp && sum(point.tcp) };
    } else if (totalBase >= 1 && traffic < totalBase * 0.3) {
      drop = { kind: "traffic_drop", since: point.at, value: traffic, baseline: totalBase };
    } else if (active && traffic === 0) {
      drop = { kind: "session_idle", since: point.at, value: 0, baseline: totalBase };
    }
    if (!drop || entry.congestion) return;
    if (prior.dropSince?.kind === drop.kind) drop = { ...prior.dropSince, value: drop.value, tcpMbps: drop.tcpMbps };
    entry.dropSince = drop;
    if (point.at - drop.since >= (drop.kind === "session_idle" ? 15000 : 3000)) {
      entry.drop = drop;
      emit(drop.kind, drop);
    }
  }

  private detectBurst<T extends Counter>(entry: Series<T>, prior: Series<T>, point: Rate, emit: (type: Detection["type"], details: Burst) => void) {
    entry.baselineFrom = prior.baselineFrom;
    const comparison = entry.points.filter(sample => sample.at >= (entry.baselineFrom ?? 0)
      && point.at - sample.at >= 5_000 && point.at - sample.at <= 65_000);
    const window = [...entry.points.filter(sample => point.at - sample.at < 4_000), point];
    const baseline = (direction: "rx" | "tx") => {
      const values = comparison.map(sample => sample[direction]).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)] ?? 0;
    };
    const weight = window.reduce((sum, sample) => sum + sample.intervalMs, 0);
    const average = (direction: "rx" | "tx") => window.reduce((sum, sample) => sum + sample[direction] * sample.intervalMs, 0) / weight;
    entry.cooldownUntil = prior.cooldownUntil;
    if (prior.burst) {
      const { direction, since } = prior.burst;
      const value = average(direction);
      if (value <= prior.burst.baseline + 1) {
        entry.cooldownUntil = point.at + 30_000;
        emit("bandwidth_recovered", { ...prior.burst, value });
      } else {
        const settledAfter = prior.burst.onset === "new_traffic" ? 12_000 : 30_000;
        const steady = window.length >= 2 && window.every(sample => Math.abs(sample[direction] - value) <= Math.max(0.75, value * 0.12));
        if (point.at - since >= settledAfter && steady) {
          // Exclude the old load level once a sustained step becomes normal.
          entry.baselineFrom = since + 2_000;
        } else {
          entry.burst = { ...prior.burst, value };
        }
      }
      return;
    }
    if (comparison.length < 3 || (prior.cooldownUntil ?? 0) > point.at) return;
    const candidates = (["rx", "tx"] as const).map(direction => ({ direction, value: point[direction], baseline: baseline(direction) }))
      .filter(item => item.value - item.baseline >= 3 && item.value >= item.baseline * 1.4)
      .sort((a, b) => (b.value - b.baseline) - (a.value - a.baseline));
    const candidate = candidates[0];
    if (!candidate) return;
    const preceding = prior.warning?.direction === candidate.direction ? prior.warning : undefined;
    const onset = candidate.baseline <= 0.25 ? "new_traffic" : "growth";
    if (preceding && average(candidate.direction) - preceding.baseline >= 3) {
      entry.burst = { ...preceding, value: average(candidate.direction) };
      emit("bandwidth_burst", entry.burst);
    } else {
      entry.warning = { ...candidate, since: point.at, onset };
    }
  }

  private detectCongestion(entry: Series<z.infer<typeof ruleSchema>>, prior: Series<z.infer<typeof ruleSchema>>, point: Rate,
    emit: (type: Detection["type"], details: Congestion) => void, interfaceErrors?: number) {
    const quality = entry.latest.clientTCP;
    entry.congestionCooldownUntil = prior.congestionCooldownUntil;
    // This channel only asserts congestion from attributable live TCP sockets.
    if (!quality) return;
    point.rttMs = quality.rttMs;
    const recent = entry.points.flatMap(row => row.rttMs === undefined ? [] : [row.rttMs]).sort((a, b) => a - b);
    const rttBaseline = recent[Math.floor(recent.length / 2)] ?? 0;
    const retransmits = quality.retransmits !== undefined && quality.retransmits >= 2;
    const queue = quality.sendQueueBytes >= 64 * 1024;
    const rtt = quality.rttMs !== undefined && quality.rttMs >= Math.max(120, rttBaseline * 1.5);
    const signals = [retransmits && "retransmits", queue && "send_queue", rtt && "rtt"].filter((signal): signal is string => !!signal);
    const businessTraffic = point.rx + point.tx >= 0.5 || queue;
    const abnormal = quality.sockets > 0 && signals.length >= 2 && businessTraffic;
    const previous = entry.points.at(-1);
    const losingThroughput = previous && previous.rx + previous.tx >= 1 &&
      point.rx + point.tx <= (previous.rx + previous.tx) * 0.8;
    const early = quality.sockets > 0 && businessTraffic && rtt && quality.retransmits === 1 &&
      quality.sendQueueBytes >= 32 * 1024 && losingThroughput;
    const since = prior.congestion?.since ?? prior.congestionWarning?.since ?? point.at;
    const cooled = (prior.congestionCooldownUntil ?? 0) <= point.at;
    if (!abnormal) {
      if (!prior.congestion) {
        if (early && cooled) {
          entry.congestionWarning = { since, signals: ["retransmits", "send_queue", "rtt"], interfaceErrors };
        }
        return;
      }
      if (quality.retransmits === undefined || quality.rttMs === undefined || quality.sendQueueBytes >= 32 * 1024) {
        entry.congestion = prior.congestion;
        return;
      }
      entry.consecutiveHealthy = (prior.consecutiveHealthy ?? 0) + 1;
      if (entry.consecutiveHealthy < 3) entry.congestion = prior.congestion;
      else {
        entry.congestionCooldownUntil = point.at + 30_000;
        emit("tcp_recovered", prior.congestion);
      }
      return;
    }
    // Interface errors are context only. They never create a per-rule signal.
    const evidence: Congestion = { since, signals, interfaceErrors };
    if (prior.congestion || prior.confirmableCongestionWarning) {
      entry.congestion = evidence;
      if (!prior.congestion) emit("tcp_congestion", evidence);
    } else if (cooled) {
      entry.congestionWarning = evidence;
      entry.confirmableCongestionWarning = true;
    }
  }

  private view<T extends Counter>(host: Host | undefined, entry: Series<T> | undefined, freshnessMs = monitoringFreshnessMs) {
    const current = !!entry && !!host && entry.tick === host.tick && entry.at === host.at;
    const stale = !!entry && this.now() - entry.at > freshnessMs;
    const status: MonitoringSampleStatus = stale ? "stale" : !current ? "missing" : entry.points.length ? "fresh" : "baseline";
    return {
      status, latest: entry?.latest ?? null, at: entry?.at ?? null,
      collectedAt: current ? host.collectedAt : null,
      rate: status === "fresh" ? entry!.points.at(-1)! : null,
      drop: status === "fresh" ? entry?.drop ?? null : null,
      points: entry?.points ?? [], burst: status === "fresh" ? entry?.burst ?? null : null,
      warning: status === "fresh" ? entry?.warning ?? null : null,
      congestion: status === "fresh" ? entry?.congestion ?? null : null,
      congestionWarning: status === "fresh" ? entry?.congestionWarning ?? null : null,
    };
  }

  kernelRule(hostId: number, ruleId: number) {
    const host = this.kernelHosts.get(hostId);
    const current = this.hosts.get(hostId);
    return this.view(host?.process === current?.process ? host : undefined,
      this.kernelRules.get(`${hostId}:${ruleId}`), kernelFreshnessMs);
  }

  rule(hostId: number, ruleId: number) {
    return this.view(this.hosts.get(hostId), this.rules.get(`${hostId}:${ruleId}`));
  }

  // A quota spans process and panel restarts. Persist only the kernel boot
  // identity and the selected interface, never an aggregate of bridge devices.
  quotaSample(hostId: number, interfaceName?: string | null) {
    const host = this.networkHosts.get(hostId);
    const nic = interfaceName || host?.defaultInterface;
    if (!host || !nic || nic === "lo" || this.now() - host.at > monitoringFreshnessMs) return null;
    const entry = this.networkInterfaces.get(`${hostId}:${nic}`);
    if (!entry || entry.tick !== host.tick || entry.at !== host.at || !entry.latest.identity) return null;
    const boot = host.process.split(":")[0] || host.process;
    return { at: host.at, nic, identity: `${boot}:${entry.latest.identity}`, rx: entry.latest.rx, tx: entry.latest.tx };
  }

  host(hostId: number, interfaceName?: string | null) {
    const ruleHost = this.hosts.get(hostId);
    const fastHost = this.networkHosts.get(hostId);
    const dedicated = fastHost && (!ruleHost || ruleHost.startedAt <= fastHost.startedAt) ? fastHost : undefined;
    const host = dedicated ?? ruleHost;
    const networkInterface = interfaceName || host?.defaultInterface || null;
    const series = dedicated ? this.networkInterfaces : this.interfaces;
    return {
      ...this.view(host, networkInterface ? series.get(`${hostId}:${networkInterface}`) : undefined),
      perInterface: host !== undefined, interface: networkInterface,
      tcp: ruleHost && this.now() - ruleHost.at <= monitoringFreshnessMs ? ruleHost.tcp ?? null : null,
    };
  }
}

export const monitoringLive = new MonitoringLive();
