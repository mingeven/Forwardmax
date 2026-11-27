import { legacyHostCompatibility, type HostCompatibilityDetails } from "../shared/hostCompatibility";
import { normalizeAgentText } from "./agentInputValidation";
import { setBoundedMapValue } from "./boundedCache";

const reports = new Map<number, { details: HostCompatibilityDetails; reportedAt: number }>();

function text(value: unknown, maxLength: number) {
  return typeof value === "string" ? normalizeAgentText(value, maxLength) : "";
}

export function updateAgentHostCompatibility(hostId: number, value: unknown, now = Date.now()) {
  if (!Number.isSafeInteger(hostId) || hostId <= 0 || !value || typeof value !== "object" || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  const details = {
    osName: text(raw.osName, 256),
    osId: text(raw.osId, 32).toLowerCase(),
    osVersion: text(raw.osVersion, 32),
    platform: text(raw.platform, 32).toLowerCase(),
    arch: text(raw.arch, 32).toLowerCase(),
    kernel: text(raw.kernel, 128),
    gostVersion: text(raw.gostVersion, 64),
    fxpVersion: text(raw.fxpVersion, 64),
  };
  if (!details.platform || !details.arch) return;
  setBoundedMapValue(reports, hostId, { details, reportedAt: now }, 5000);
}

export function getAgentHostCompatibility(hostId: number, legacyOsInfo: unknown, now = Date.now()) {
  const report = reports.get(hostId);
  const osName = report?.details.osName || text(legacyOsInfo, 256);
  const legacy = legacyHostCompatibility(osName);
  return {
    osName,
    osId: report?.details.osId || legacy.osId,
    osVersion: report?.details.osVersion || legacy.osVersion,
    platform: report?.details.platform || legacy.platform,
    arch: report?.details.arch || legacy.arch,
    kernel: report?.details.kernel ?? "",
    gostVersion: report?.details.gostVersion ?? "",
    fxpVersion: report?.details.fxpVersion ?? "",
    reportedAt: report?.reportedAt ?? null,
    stale: !!report && now - report.reportedAt > 10 * 60_000,
  };
}
