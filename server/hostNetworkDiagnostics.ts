import { randomBytes } from "node:crypto";
import { z } from "zod";
import { clientEntryIPv4 } from "../shared/clientEntryAddresses";
import { setBoundedMapValue } from "./boundedCache";

const freshness = 60_000;
const rows = (limit: number) => z.array(z.string().max(240)).max(limit).nullable();
const flag = z.enum(["", "0", "1", "2"]);
const reportSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  interfaces: z.array(z.object({
    name: z.string().max(32), up: z.boolean(), carrier: flag, rpFilter: flag,
    addresses: z.array(z.string().max(18)).max(16).nullable(),
  })).max(32).nullable(),
  defaultRoute: rows(4), rules: rows(48), routes: rows(96), listeners: rows(96), rpFilter: flag,
  publicIPv4: z.string().refine(value => !value || clientEntryIPv4(value)), truncated: z.boolean(),
});
type Report = z.infer<typeof reportSchema>;
const capability = new Map<number, number>();
const samples = new Map<number, { id: string; requestedAt: number; result?: { report: Report; receivedAt: number } }>();

export function recordHostNetworkDiagnostics(hostId: number, body: { networkDiagnosticsVersion?: unknown; networkDiagnostics?: unknown }) {
  if (body.networkDiagnosticsVersion !== 1) {
    capability.delete(hostId);
    return;
  }
  const now = Date.now();
  setBoundedMapValue(capability, hostId, now, 8192);
  const request = samples.get(hostId);
  if (!request || request.result || now - request.requestedAt >= freshness) return;
  const report = reportSchema.safeParse(body.networkDiagnostics);
  if (report.success && report.data.id === request.id) {
    request.result = { report: report.data, receivedAt: now };
    return;
  }
  return request.id;
}

export function readHostNetworkDiagnostics(hostId: number, online: boolean) {
  const now = Date.now();
  const request = samples.get(hostId);
  const receivedAt = request?.result?.receivedAt ?? null;
  const report = request?.result?.report ?? null;
  const status: "offline" | "unsupported" | "stale" | "ready" | "idle" | "timeout" | "pending" = !online ? "offline" : now - (capability.get(hostId) ?? 0) >= freshness ? "unsupported"
    : report ? now - receivedAt! >= freshness ? "stale" : "ready"
    : !request ? "idle" : now - request.requestedAt >= freshness ? "timeout" : "pending";
  return { status, receivedAt, report } as const;
}

export function requestHostNetworkDiagnostics(hostId: number, online: boolean) {
  const current = readHostNetworkDiagnostics(hostId, online);
  if (["offline", "unsupported", "pending"].includes(current.status)) return current;
  const now = Date.now();
  if (now - (samples.get(hostId)?.requestedAt ?? 0) < 10_000) return current;
  setBoundedMapValue(samples, hostId, { id: randomBytes(16).toString("hex"), requestedAt: now }, 128);
  return readHostNetworkDiagnostics(hostId, online);
}
