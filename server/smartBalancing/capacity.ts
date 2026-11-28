import type { MonitoringCapacity } from "../../shared/monitoring";

export type DirectionalMbps = { upload: number; download: number };
type LoadSample = DirectionalMbps & { at: number };

export function estimateLoad(points: LoadSample[], live: LoadSample) {
  const recent = points.filter(point => point.at <= live.at && live.at - point.at <= 60_000);
  const previous = recent.find(point => live.at - point.at >= 3_000);
  const project = (key: keyof DirectionalMbps) => {
    const growth = previous ? Math.max(0, live[key] - previous[key]) / (live.at - previous.at) * 3000 : 0;
    return Math.max(live[key] + growth, ...recent.map(point => point[key]));
  };
  return { upload: project("upload"), download: project("download") };
}

export function remainingCapacity(
  limits: DirectionalMbps | null,
  load: DirectionalMbps | null,
  reservePercent: number,
  fixedReserve = 0,
  totalLimit: number | null = null,
) {
  if (!limits || !load) return null;
  const remaining = (limit: number, used: number) => Math.max(0, limit * (1 - reservePercent / 100) - used - fixedReserve);
  return {
    upload: remaining(limits.upload, load.upload),
    download: remaining(limits.download, load.download),
    total: totalLimit === null ? null : remaining(totalLimit, load.upload + load.download),
  };
}

export function nodeLimits(config: MonitoringCapacity): DirectionalMbps | null {
  const input = config.availableIn ?? (config.type === "dedicated" ? config.ratedIn : null);
  const output = config.availableOut ?? (config.type === "dedicated" ? config.ratedOut : null);
  return input === null || output === null ? null : {
    upload: Math.min(input, config.limitIn ?? input), download: Math.min(output, config.limitOut ?? output),
  };
}

type Headroom = ReturnType<typeof remainingCapacity>;
export type Reservation = { resource: string; upload: number; download: number };

export class CapacityLedger {
  private readonly remaining: Map<string, Headroom>;

  constructor(limits: Iterable<readonly [string, Headroom]>) {
    this.remaining = new Map(Array.from(limits, ([key, limit]) => [key, limit && { ...limit }]));
  }

  check(request: Reservation[]) {
    const amounts = new Map<string, DirectionalMbps>();
    for (const { resource, upload, download } of request) {
      if (![upload, download].every(value => Number.isFinite(value) && value >= 0)) throw new Error("Invalid reservation");
      const existing = amounts.get(resource) ?? { upload: 0, download: 0 };
      amounts.set(resource, { upload: existing.upload + upload, download: existing.download + download });
    }
    const rows = Array.from(amounts, ([resource, amount]) => {
      const available = this.remaining.get(resource) ?? null;
      const result = available === null ? "capacity-unknown" :
        amount.upload > available.upload || amount.download > available.download ||
        (available.total !== null && amount.upload + amount.download > available.total)
          ? "capacity-insufficient" : null;
      return { resource, amount, available: available && { ...available }, result };
    });
    return rows;
  }

  reserve(request: Reservation[]) {
    const rows = this.check(request);
    if (rows.some(row => row.result)) return { accepted: false, rows };
    // The simulation commits all boundaries synchronously in one worker turn.
    for (const { resource, available, amount } of rows) {
      this.remaining.set(resource, {
        upload: available!.upload - amount.upload, download: available!.download - amount.download,
        total: available!.total === null ? null : available!.total - amount.upload - amount.download,
      });
    }
    return { accepted: true, rows };
  }
}
