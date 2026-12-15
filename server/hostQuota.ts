import { z } from "zod";
import { billingDaysInMonth } from "../shared/billingTime";
import { quotaCalendar, quotaConfigSchema, type QuotaConfig } from "../shared/hostQuota";

const counter = z.number().int().nonnegative();
const sampleSchema = z.object({
  at: counter, nic: z.string().max(96), identity: z.string().max(206), rx: counter, tx: counter,
});
export type QuotaSample = z.output<typeof sampleSchema>;
const ledgerSchema = z.object({
  config: quotaConfigSchema, cycle: z.string(), seen: z.number().int().min(0).max(4),
  rx: counter, tx: counter, offset: z.number().int(), measured: z.boolean(), partial: z.boolean(),
  last: sampleSchema.nullable(),
  days: z.array(z.object({ day: z.string(), bytes: counter, complete: z.boolean() })).max(8),
});
export type QuotaLedger = z.output<typeof ledgerSchema>;
export function parseQuota(raw: string) {
  return ledgerSchema.parse(JSON.parse(raw));
}

const dayMs = 86_400_000;
const shift = (day: string, n: number) => new Date(Date.parse(day) + n * dayMs).toISOString().slice(0, 10);
const dayOf = (config: QuotaConfig, at: number) => quotaCalendar(config.timeZone).format(at);

export function quotaPeriod(config: QuotaConfig, today: string) {
  if (config.mode === "fixed" || config.mode === "unlimited") {
    return { start: null, end: null, active: true };
  }
  if (config.mode === "custom") {
    return { start: config.start, end: config.end, active: today >= config.start! && today < config.end! };
  }
  const anchor = config.mode === "purchase" ? config.start : null;
  const [year, month] = today.split("-").map(Number);
  const day = anchor ? Number(anchor.slice(-2)) : config.resetDay;
  const boundary = (offset: number) => {
    const d = new Date(Date.UTC(year, month - 1 + offset, 1));
    d.setUTCDate(Math.min(day, billingDaysInMonth(d.getUTCFullYear(), d.getUTCMonth() + 1)));
    return d.toISOString().slice(0, 10);
  };
  if (anchor && today < anchor) return { start: anchor, end: null, active: false };
  const offset = today < boundary(0) ? -1 : 0;
  return { start: boundary(offset), end: boundary(offset + 1), active: true };
}

function counted({ config, rx, tx }: QuotaLedger) {
  return config.direction === "max" ? Math.max(rx, tx)
    : config.direction === "inbound" ? rx : config.direction === "outbound" ? tx : rx + tx;
}

function currentCycle(state: QuotaLedger, at: number) {
  const { start } = quotaPeriod(state.config, dayOf(state.config, at));
  if (start && state.cycle !== start) {
    state.cycle = start;
    state.seen = 0;
    state.rx = state.tx = state.offset = 0;
    state.partial = state.measured = false;
  }
}

/** Advance only from an authenticated per-interface cumulative sample. Samples
 * are attributed to the calendar day of the observation. Do not spread an
 * outage's bytes over invented days, or roll a partial day into a forecast. */
export function observeQuota(state: QuotaLedger, next: QuotaSample | null, now: number) {
  const prev = state.last;
  if (next && (!prev || next.at > prev.at)) {
    const today = dayOf(state.config, next.at);
    const { active, start } = quotaPeriod(state.config, today);
    currentCycle(state, next.at);
    const gap = !prev || next.at - prev.at > 120_000;
    const same = prev && prev.nic === next.nic && prev.identity === next.identity;
    const oldDay = prev && dayOf(state.config, prev.at);
    const previous = state.days.at(-1);
    const discontinuity = !same || gap || next.rx < prev.rx || next.tx < prev.tx;
    if (previous && discontinuity) previous.complete = false;
    if (!previous || previous.day !== today) {
      state.days.push({ day: today, bytes: 0, complete: !discontinuity && active });
      state.days = state.days.slice(-8);
    }
    const bucket = state.days.at(-1)!;
    // Short cross-midnight intervals are charged once. An offline interval
    // spanning reset cannot be allocated to the new cycle with confidence.
    const crossedGap = gap && !!start && !!oldDay && oldDay < start;
    if (active && prev && same && !crossedGap) {
      const before = counted(state);
      state.rx += Math.max(0, next.rx - prev.rx);
      state.tx += Math.max(0, next.tx - prev.tx);
      if (today === oldDay || !gap) bucket.bytes += counted(state) - before;
      if (next.rx >= prev.rx && next.tx >= prev.tx) state.measured = true;
    }
    if (active && prev && discontinuity) state.partial = true;
    state.last = next;
  }
  currentCycle(state, now);
}

export function changeQuota(previous: QuotaLedger | null, config: QuotaConfig, sample: QuotaSample | null, now: number, calibration?: number): QuotaLedger {
  if (previous) observeQuota(previous, sample, now);
  const period = quotaPeriod(config, dayOf(config, now));
  const previousConfig = previous?.config;
  const sameWindow = previousConfig && previousConfig.mode === config.mode && previousConfig.timeZone === config.timeZone
    && previousConfig.start === config.start && previousConfig.end === config.end && previousConfig.resetDay === config.resetDay;
  const sameDirection = previousConfig?.direction === config.direction;
  const state: QuotaLedger = previous || {
    config, days: [], cycle: period.start ?? "total", seen: 0, rx: 0, tx: 0, offset: 0,
    measured: false, partial: false, last: null,
  };
  const priorUsed = counted(state) + state.offset;
  if (!sameWindow || !sameDirection) {
    // A different schedule cannot recreate previous periods. Preserve the
    // known reading unless the administrator explicitly supplies a replacement.
    state.days = [];
    state.cycle = period.start ?? "total";
    state.rx = state.tx = 0;
    state.offset = priorUsed;
    state.partial = !!previous;
    if (!sameWindow) state.seen = 0;
  }
  state.config = config;
  if (!previous) observeQuota(state, sample, now);
  if (calibration !== undefined) {
    state.offset = calibration - counted(state);
    state.partial = false;
    state.measured = true;
    // Never count bytes predating a manual correction on an offline host.
    if (!sample) state.last = null;
  }
  return state;
}

export function quotaView(ledger: QuotaLedger, now: number) {
  const state = { ...ledger };
  currentCycle(state, now);
  const { config, last, days } = state;
  const today = dayOf(config, now);
  const period = quotaPeriod(config, today);
  const used = state.measured ? counted(state) + state.offset : null;
  const limit = config.limitBytes;
  const left = used !== null && limit > 0 ? Math.max(0, limit - used) : null;
  const percent = used !== null && limit > 0 ? used / limit * 100 : null;
  const level = percent === null ? 0 : config.thresholds.filter(threshold => used! >= Math.ceil(limit * threshold / 100)).length;
  const stale = !last || now - last.at > 120_000;
  const prior = days.filter(d => d.day < today && d.day >= shift(today, -7) && d.complete);
  const dailyAverage = prior.length === 7 ? prior.reduce((n, d) => n + d.bytes, 0) / 7 : null;
  const bucket = days.find(day => day.day === today);
  const remainingDays = !stale && !state.partial && period.active && dailyAverage && left ? left / dailyAverage : null;
  const estimate = remainingDays && remainingDays < 36525 ? dayOf(config, now + remainingDays * dayMs) : null;
  return {
    config, used, left, percent, level, period, dailyAverage,
    estimate: estimate && (!period.end || estimate < period.end) ? estimate : null,
    todayBytes: bucket && last && !stale && period.active && state.measured ? bucket.bytes : null,
    todayPartial: !bucket?.complete, partial: state.partial, stale,
    lastAt: last?.at ?? null, interfaceName: last?.nic ?? null,
  };
}
