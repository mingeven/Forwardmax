import { z } from "zod";
import { BILLING_TIME_ZONE } from "./billingTime";

export const quotaUnits = { GB: 1e9, GiB: 2 ** 30, TB: 1e12, TiB: 2 ** 40 } as const;
export const quotaModes = { unlimited: "不限流量", fixed: "固定总量", monthly: "每月指定日", purchase: "按购买日每月重置", custom: "自定义起止日期" };
export const quotaDirections = { inbound: "仅入站", outbound: "仅出站", both: "入站与出站合计", max: "上下行取较大值" };

const zoneCache = new Map<string, Intl.DateTimeFormat>();
export function quotaCalendar(timeZone: string) {
  let calendar = zoneCache.get(timeZone);
  if (!calendar) {
    calendar = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    if (zoneCache.size >= 32) zoneCache.delete(zoneCache.keys().next().value!);
    zoneCache.set(timeZone, calendar);
  }
  return calendar;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}, "日期无效");
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const quotaConfigSchema = z.object({
  mode: z.enum(["unlimited", "fixed", "monthly", "purchase", "custom"]).default("unlimited"),
  direction: z.enum(["inbound", "outbound", "both", "max"]).default("both"),
  limitBytes: bytes.default(0),
  unit: z.enum(["GB", "GiB", "TB", "TiB"]).default("GB"),
  resetDay: z.number().int().min(1).max(31).default(1),
  start: date.nullable().default(null),
  end: date.nullable().default(null),
  timeZone: z.string().trim().min(1).max(64).refine(zone => {
    try { quotaCalendar(zone); return true; } catch { return false; }
  }, "请输入有效时区，如 Asia/Shanghai").default(BILLING_TIME_ZONE),
  thresholds: z.array(z.number().int().min(1).max(100)).length(4)
    .refine(levels => levels[3] === 100 && levels.every((v, i) => !i || v > levels[i - 1]), "预警阈值应递增，最后一级为 100%")
    .default([80, 90, 95, 100]),
  notify: z.boolean().default(false),
}).strict().refine(plan => plan.mode === "unlimited" ? plan.limitBytes === 0 : plan.limitBytes > 0, "请检查流量额度")
  .refine(plan => plan.mode !== "purchase" || !!plan.start, "请填写购买日期")
  .refine(plan => plan.mode !== "custom" || !!plan.start && !!plan.end && plan.start < plan.end, "结束日期必须晚于起始日期");

export type QuotaConfig = z.output<typeof quotaConfigSchema>;
export const quotaChangeSchema = z.object({
  hostId: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  config: quotaConfigSchema,
  calibrateBytes: bytes.optional(),
}).strict();
