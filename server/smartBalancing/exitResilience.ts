import { isIPv4 } from "node:net";
import { z } from "zod";
import { balancingId } from "../../shared/smartBalancing";
import { exitExecutionProfile } from "./exitAuthorization";

const integer = (min: number, max: number, initial: number) => z.number().int().min(min).max(max).default(initial);

export const exitResilienceSettings = z.object({
  probeIntervalMs: integer(500, 30_000, 1500),
  probeTimeoutMs: integer(100, 3000, 750),
  recoverySamples: integer(2, 10, 3),
  cooldownSeconds: integer(1, 120, 5),
  rampSeconds: integer(1, 120, 5),
  flapCount: integer(2, 10, 3),
  flapWindowSeconds: integer(1, 300, 60),
  flapHoldSeconds: integer(1, 600, 45),
  autonomySeconds: integer(0, 300, 75),
  autonomySlots: integer(1, 4, 2),
}).refine(row => row.probeTimeoutMs < row.probeIntervalMs && row.flapHoldSeconds >= row.cooldownSeconds &&
  row.flapWindowSeconds >= row.cooldownSeconds, "Probe timeout must fit the interval and flap limits must cover cooldown");

export function exitResilienceAvailable() {
  const profile = exitExecutionProfile();
  return profile === "production" || (profile === "isolated" && process.env.FORWARDMAX_ISOLATED_EXIT_RESILIENCE === "1");
}

const events = ["exit-unreachable", "exit-recovered", "exit-flapping", "target-unreachable", "exit-setup-unverified",
  "control-lease-expired", "control-lease-renewed", "new-connection-recovered", "no-healthy-exit"] as const;
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const endpoint = z.string().max(22).refine(address => {
  const [host, port, extra] = address.split(":");
  return extra === undefined && isIPv4(host) && /^\d{1,5}$/.test(port ?? "") && Number(port) > 0 && Number(port) <= 65535;
});
const reportSchema = z.array(z.object({
  tunnelId: balancingId,
  state: z.enum(["off", "live", "autonomous", "expired"]),
  since: timestamp.optional(),
  faults: z.array(z.object({
    at: timestamp, since: timestamp.optional(), type: z.enum(events), address: endpoint.optional(), ruleId: balancingId.optional(),
  })).max(48),
  endpoints: z.array(z.object({ address: endpoint, state: z.enum(["probing", "quarantined", "ready", "withheld"]),
    active: z.number().int().min(0).max(100_000) })).max(32),
})).max(8);
export type ExitResilienceReports = z.infer<typeof reportSchema>;

const reports = new Map<number, { receivedAt: number; rows: ExitResilienceReports }>();
export function recordExitResilience(hostId: number, payload: unknown, allowedTunnels: readonly number[], now = Date.now()) {
  if (!exitResilienceAvailable() || allowedTunnels.length === 0) return;
  const parsed = reportSchema.safeParse(payload);
  if (!parsed.success) return;
  const permitted = new Set(allowedTunnels);
  const existing = reports.get(hostId);
  const next = new Map(existing?.rows.filter(row => permitted.has(row.tunnelId)).map(row => [row.tunnelId, row]));
  for (const row of parsed.data) {
    if (permitted.has(row.tunnelId)) next.set(row.tunnelId, row);
  }
  if (next.size === 0) return;
  for (const [id, report] of reports) {
    if (now - report.receivedAt > 600_000) reports.delete(id);
  }
  if (reports.size >= 64 && !reports.has(hostId)) return;
  reports.set(hostId, { receivedAt: now, rows: [...next.values()] });
}

export function readExitResilience(hostId: number, tunnelId: number, now: number) {
  const report = reports.get(hostId);
  const row = report?.rows.find(row => row.tunnelId === tunnelId);
  return row && report ? { ...row, receivedAt: report.receivedAt, stale: now - report.receivedAt > 25_000 } : null;
}
