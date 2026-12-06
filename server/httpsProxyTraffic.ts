import { z } from "zod";
import { HTTPS_PROXY_MAX_PER_HOST } from "../shared/httpsProxy";
import { billingCalendarParts } from "../shared/billingTime";
import { setBoundedMapValue } from "./boundedCache";
import { executeRaw, queryRaw } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";
import { withKeyedTaskLock } from "./keyedTaskLock";

const support = new Map<number, { at: number; supported: boolean }>();
const keySchema = z.string().regex(/^[0-9a-f]{32}$/);
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const counts = z.object({ in: bytes, out: bytes });
const reportSchema = z.object({
  id: keySchema, epoch: keySchema, total: counts,
  days: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), counts).refine(days => Object.keys(days).length <= 70),
});
type Report = z.infer<typeof reportSchema>;
type Row = { resourceKey: string; epoch: string; totals: string; updatedAt: number };
const table = () => q("https_proxy_traffic");

export function proxyTrafficCapability(hostId: number, supported: boolean) {
  setBoundedMapValue(support, hostId, { supported, at: Date.now() }, 10_000);
}

function dayKey(date: number) {
  const { year, month, day } = billingCalendarParts(date);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const maxCounter = (a: { in: number; out: number }, b: { in: number; out: number }) =>
  ({ in: Math.max(a.in, b.in), out: Math.max(a.out, b.out) });
const zero = { in: 0, out: 0 };

export function mergeProxyTraffic(previous: Report | null, next: Report, now: number) {
  const today = dayKey(now);
  const first = dayKey(now - 62 * 86_400_000);
  const days: Report["days"] = {};
  for (const day of [...new Set([...Object.keys(previous?.days ?? {}), ...Object.keys(next.days)])].sort()) {
    if (day >= first && day <= today) days[day] = maxCounter(previous?.days[day] ?? zero, next.days[day] ?? zero);
  }
  return { id: next.id, epoch: next.epoch, total: maxCounter(previous?.total ?? zero, next.total), days };
}

export async function ingestProxyTraffic(resourceIds: Set<string>, body: unknown, now = Date.now()) {
  const parsed = z.array(reportSchema).max(2 * HTTPS_PROXY_MAX_PER_HOST).safeParse(body);
  if (!parsed.success) return;
  for (const report of parsed.data) {
    if (!resourceIds.has(report.id)) continue;
    await withKeyedTaskLock(`https-proxy-traffic:${report.id}`, async () => {
      const [existing] = await queryRaw<Row>(`SELECT * FROM ${table()} WHERE ${q("resourceKey")}=? AND ${q("epoch")}=?`, [report.id, report.epoch]);
      const previous = existing ? reportSchema.parse(JSON.parse(existing.totals)) : null;
      const value = JSON.stringify(mergeProxyTraffic(previous, report, now));
      const timestamp = Math.floor(now / 1000);
      if (existing) {
        if (value !== existing.totals || timestamp - Number(existing.updatedAt) >= 300) {
          await executeRaw(`UPDATE ${table()} SET ${q("totals")}=?, ${q("updatedAt")}=? WHERE ${q("resourceKey")}=? AND ${q("epoch")}=?`,
            [value, timestamp, report.id, report.epoch]);
        }
      } else {
        await executeRaw(`INSERT INTO ${table()} (${q("resourceKey")},${q("epoch")},${q("totals")},${q("updatedAt")}) VALUES (?,?,?,?)`,
          [report.id, report.epoch, value, timestamp]);
      }
    });
  }
}

export async function proxyTrafficRows(ids: string[]) {
  const rows: Row[] = [];
  for (let offset = 0; offset < ids.length; offset += 400) {
    const batch = ids.slice(offset, offset + 400);
    rows.push(...await queryRaw<Row>(`SELECT * FROM ${table()} WHERE ${q("resourceKey")} IN (${batch.map(() => "?").join(",")})`, batch));
  }
  return rows;
}

export function summarizeProxyTraffic(rows: Row[], hostId: number, online: boolean, now = Date.now()) {
  const agent = support.get(hostId);
  const freshSupport = online && agent && now - agent.at < 90_000;
  const today = dayKey(now);
  const month = today.slice(0, 7);
  let dayIn = 0, dayOut = 0, monthTotal = 0, lifetime = 0, lastAt = 0;
  for (const row of rows) {
    const report = reportSchema.parse(JSON.parse(row.totals));
    const day = report.days[today];
    dayIn += day?.in ?? 0;
    dayOut += day?.out ?? 0;
    for (const [date, values] of Object.entries(report.days)) {
      if (date.startsWith(month) && date <= today) monthTotal += values.in + values.out;
    }
    lifetime += report.total.in + report.total.out;
    lastAt = Math.max(lastAt, Number(row.updatedAt));
  }
  const status = freshSupport && !agent.supported ? "unsupported" : !lastAt ? "unreported" :
    !online || now - lastAt * 1000 > 370_000 ? "stale" : "reported";
  return { status, dayIn: lastAt ? dayIn : null, dayOut: lastAt ? dayOut : null,
    monthTotal: lastAt ? monthTotal : null, lifetime: lastAt ? lifetime : null, lastAt: lastAt || null };
}
