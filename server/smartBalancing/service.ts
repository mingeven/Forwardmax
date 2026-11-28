import { createHash } from "node:crypto";
import { balancingConfig, type BalancingConfig } from "../../shared/smartBalancing";
import { getTunnelLatencySeries } from "../repositories/metricsRepository";
import { getBalancingTelemetry } from "../repositories/monitoringRepository";
import { getSetting, getSettings, setSetting } from "../repositories/settingsRepository";
import { seamlessBackgroundPaused } from "../seamlessMigrationState";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { buildCapacity, prepareDecisions, simulateDecisions, type CapacityInput, type DecisionInput } from "./decisions";
import { isExactTunnel, tunnelRevision } from "./paths";
import { RecommendationStability } from "./stability";

const configKey = "smart-balancing:v1:config";
const slots = Array.from({ length: 16 }, (_, index) => "smart-balancing:v1:log:" + index);
const intervalMs = 15_000;
const recommendation = new RecommendationStability();
const history = new Map<number, { revision: number; fetchedAt: number; result: { at: number; ratio: number } | undefined }>();

type DecisionLog = {
  at: number; reservePercent: number; policies: DecisionInput[]; resources: Record<string, CapacityInput>;
  outcome: Array<{ ruleId: number; proposed: number | null; candidates: { id: number; reasons: string[] }[] }>;
};

let running = false;
let started = false;
let latest: Omit<ReturnType<typeof prepareDecisions>, "decisions"> & ReturnType<typeof simulateDecisions> & { at: number } | null = null;
let state: "off" | "sampling" | "ready" | "error" = "off";
let configFingerprint = "";

export async function readBalancingConfig() {
  const raw = await getSetting(configKey);
  return balancingConfig.parse(raw ? JSON.parse(raw) : {});
}

export async function saveBalancingConfig(config: BalancingConfig) {
  await withKeyedTaskLock(configKey, async () => {
    await setSetting(configKey, JSON.stringify(config));
    latest = null;
    state = config.mode === "off" ? "off" : "sampling";
    recommendation.reset();
  });
}

export function balancingStatus() {
  return { state, latest: latest && Date.now() - latest.at <= 2 * intervalMs ? latest : null };
}

export async function readDecisionLogs() {
  const records = await getSettings(slots);
  return slots.flatMap(key => {
    try {
      const record = JSON.parse(records[key] ?? "null") as DecisionLog | null;
      return record ? [record] : [];
    } catch { return []; }
  }).sort((a, b) => b.at - a.at);
}

async function readStability(config: BalancingConfig, tunnels: Awaited<ReturnType<typeof getBalancingTelemetry>>["tunnels"], now: number) {
  const result = new Map<number, { at: number; ratio: number }>();
  const ids = new Set(config.paths.map(path => path.tunnelId));
  for (const stale of history.keys()) if (!ids.has(stale)) history.delete(stale);
  // Refresh at most four history windows per cycle. Missing windows retain unknown confidence.
  let refreshed = 0;
  for (const tunnel of tunnels) {
    if (!config.paths.some(path => path.tunnelId === tunnel.id && isExactTunnel(tunnel, path))) continue;
    const revision = tunnelRevision(tunnel);
    if (!Number.isFinite(revision)) continue;
    let cached = history.get(tunnel.id);
    if ((!cached || cached.revision !== revision || now - cached.fetchedAt >= 300_000) && refreshed < 4) {
      const rows = await getTunnelLatencySeries(tunnel.id, { since: new Date(Math.max(revision + 1000, now - 86_400_000)), limit: 64 });
      const samples = rows.filter(row => row.seriesKey === "total" && row.recordedAt.getTime() > revision);
      const sent = samples.reduce((sum, row) => sum + row.probeCount, 0);
      const received = samples.reduce((sum, row) => sum + row.probeSuccesses, 0);
      cached = { revision, fetchedAt: now, result: sent >= 3 && received <= sent
        ? { ratio: received / sent, at: samples.at(-1)!.recordedAt.getTime() } : undefined };
      history.set(tunnel.id, cached);
      refreshed++;
    }
    if (cached?.revision === revision && cached.result) result.set(tunnel.id, cached.result);
  }
  return result;
}

export async function runBalancingCycle() {
  if (running || seamlessBackgroundPaused()) return;
  running = true;
  try {
    await withKeyedTaskLock(configKey, async () => {
      const config = await readBalancingConfig();
      if (config.mode === "off") {
        state = "off";
        latest = null;
        return;
      }
      state = "sampling";
      const fingerprint = createHash("sha256").update(JSON.stringify(config)).digest("hex");
      if (configFingerprint !== fingerprint) {
        latest = null;
        configFingerprint = fingerprint;
        recommendation.reset();
      }
      const hosts = new Set([
        ...config.groups.flatMap(group => group.members.map(node => node.hostId)),
        ...config.capacity.upstreams.flatMap(upstream => upstream.hosts),
      ]);
      const telemetry = await getBalancingTelemetry([...hosts], [...new Set(config.paths.map(path => path.tunnelId))], config.rules.map(row => row.ruleId));
      const stability = await readStability(config, telemetry.tunnels, Date.now());
      const at = Date.now();
      const resources = buildCapacity(config, telemetry, at);
      const inputs = prepareDecisions(config, telemetry, at, stability);
      const policies = recommendation.evaluate(inputs.decisions, config.stability, at);
      const output = simulateDecisions(policies, resources, config.capacity.reservePercent);
      const record: DecisionLog = {
        at, reservePercent: config.capacity.reservePercent, policies, resources,
        outcome: output.decisions.map(row => ({ ruleId: row.ruleId, proposed: row.proposed,
          candidates: row.alternatives.map(candidate => ({ id: candidate.id, reasons: candidate.reasons })) })),
      };
      if (seamlessBackgroundPaused()) return;
      await setSetting(slots[Math.floor(at / intervalMs) % slots.length], JSON.stringify(record));
      recommendation.record(output.decisions, at);
      latest = { ...inputs, ...output, at };
      state = "ready";
    });
  } catch {
    state = "error";
    latest = null;
  } finally { running = false; }
}

export function startSmartBalancing() {
  if (started) return;
  started = true;
  setInterval(() => void runBalancingCycle(), intervalMs).unref();
}
