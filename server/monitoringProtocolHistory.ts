import type { Rate } from "./monitoringLive";
import { quoteIdentifier as q } from "./dbCompat";
import { getDatabaseKind, executeRaw, queryRaw, withDatabaseTransaction } from "./dbRuntime";
import { monitoringMbps, protocolHistoryBucketMs as bucketMs } from "../shared/monitoring";

type Window = {
  ruleId: number; bucketAt: number; windowMs: number; peakMbps: number;
  tcpIn: number | null; tcpOut: number | null; tcpPeak: number | null;
  udpIn: number | null; udpOut: number | null; udpPeak: number | null;
};
const fields = ["ruleId", "bucketAt", "windowMs", "peakMbps", "tcpIn", "tcpOut", "tcpPeak", "udpIn", "udpOut", "udpPeak"] as const;
const columns = () => fields.map(q).join(",");

// Only the already selected accounting boundary feeds this non-billing table.
// Assign each interval once by its end timestamp, using actual observed time.
export class ProtocolHistory {
  private readonly windows = new Map<string, Window>();
  private readonly last = new Map<number, number>();

  observe(ruleId: number, points: Rate[]) {
    for (const point of points) {
      if (point.at <= (this.last.get(ruleId) ?? 0)) continue;
      this.last.set(ruleId, point.at);
      if (!point.tcp && !point.udp) continue;
      const bucketAt = Math.floor(point.at / bucketMs) * bucketMs;
      const key = ruleId + "/" + bucketAt;
      let row = this.windows.get(key);
      if (!row) {
        if (this.windows.size >= 12288) this.windows.delete(this.windows.keys().next().value!);
        row = { ruleId, bucketAt, windowMs: 0, peakMbps: 0, tcpIn: 0, tcpOut: 0, tcpPeak: 0, udpIn: 0, udpOut: 0, udpPeak: 0 };
        this.windows.set(key, row);
      }
      row.windowMs += point.intervalMs;
      row.peakMbps = Math.max(row.peakMbps, point.rx + point.tx);
      for (const kind of ["tcp", "udp"] as const) {
        const sample = point[kind];
        const input = `${kind}In` as const, output = `${kind}Out` as const, peak = `${kind}Peak` as const;
        if (!sample || row[input] == null) {
          row[input] = row[output] = row[peak] = null;
        } else {
          row[input] += sample.bytesRx;
          row[output] = row[output]! + sample.bytesTx;
          row[peak] = Math.max(row[peak]!, sample.rx + sample.tx);
        }
      }
    }
  }

  async flush(now: number) {
    for (const [id, at] of this.last) if (now - at > bucketMs * 2) this.last.delete(id);
    const ready = [...this.windows].filter(([, row]) => row.bucketAt + bucketMs + 60_000 <= now);
    if (!ready.length) return;
    await withDatabaseTransaction(async () => {
      for (let offset = 0; offset < ready.length; offset += 80) {
        const rows = ready.slice(offset, offset + 80);
        const values = rows.map(() => "(" + fields.map(() => "?").join(",") + ")").join(",");
        // Replaying a window after recovery must not stall all subsequent buckets.
        const conflict = getDatabaseKind() === "mysql" ? `ON DUPLICATE KEY UPDATE ${q("id")} = ${q("id")}`
          : `ON CONFLICT (${q("ruleId")}, ${q("bucketAt")}) DO NOTHING`;
        await executeRaw(`INSERT INTO ${q("monitoring_protocol_history")} (${columns()}) VALUES ${values} ${conflict}`,
          rows.flatMap(([, row]) => fields.map(field => row[field])));
      }
    });
    for (const [key] of ready) this.windows.delete(key);
  }
}

export async function protocolHistory(ruleId: number, since: number) {
  const rows = await queryRaw<Window>(`SELECT ${columns()} FROM ${q("monitoring_protocol_history")}
    WHERE ${q("ruleId")} = ? AND ${q("bucketAt")} >= ? ORDER BY ${q("bucketAt")} LIMIT 8641`, [ruleId, since]);
  return rows.map(row => {
    const rate = (kind: "tcp" | "udp") => {
      const rx = row[`${kind}In`], tx = row[`${kind}Out`];
      if (rx == null || tx == null || row.windowMs <= 0) return null;
      return { rx: monitoringMbps(Number(rx), row.windowMs), tx: monitoringMbps(Number(tx), row.windowMs),
        bytesRx: Number(rx), bytesTx: Number(tx), peak: Number(row[`${kind}Peak`]) };
    };
    return { at: Number(row.bucketAt), peak: Number(row.peakMbps), tcp: rate("tcp"), udp: rate("udp") };
  });
}
