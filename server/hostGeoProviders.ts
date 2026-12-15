import https from "node:https";
import { isIPv4 } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { geoCountryCodes } from "../shared/hostGeo";
import { getSettings, setSettings } from "./repositories/settingsRepository";

const key = z.string().trim().max(256).regex(/^[a-zA-Z0-9._~-]*$/).optional();
export const geoSettingsInput = z.object({
  cacheDays: z.number().int().min(1).max(30),
  ipapi: z.boolean(),
  ipinfo: z.boolean(),
  ipapiToken: key,
  ipinfoToken: key,
}).strict().refine(value => value.ipapi || value.ipinfo, "至少选择一家定位服务，或关闭 IP 地理定位总开关");

export function geoCacheDays(days: string | null | undefined) {
  const n = Number(days);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : 7;
}
const settingKeys = ["hostGeoEnabled", "hostGeoCacheDays", "geoIpapiEnabled", "geoIpinfoEnabled", "geoIpapiToken", "geoIpinfoToken"];

export function hostGeoEnabled(setting: string | null | undefined) {
  return setting == null ? process.env.FORWARDMAX_EXTERNAL_GEO === "1" : setting === "true";
}

export async function geoProviderSettings() {
  const settings = await getSettings(settingKeys);
  return {
    cacheDays: geoCacheDays(settings.hostGeoCacheDays),
    ipapi: settings.geoIpapiEnabled !== "false",
    ipinfo: settings.geoIpinfoEnabled === "true",
    ipapiConfigured: !!settings.geoIpapiToken,
    ipinfoConfigured: !!settings.geoIpinfoToken,
  };
}

export async function saveGeoProviderSettings(input: z.infer<typeof geoSettingsInput>) {
  await setSettings({
    hostGeoCacheDays: String(input.cacheDays),
    geoIpapiEnabled: String(input.ipapi),
    geoIpinfoEnabled: String(input.ipinfo),
    ...(input.ipapiToken === undefined ? {} : { geoIpapiToken: input.ipapiToken || null }),
    ...(input.ipinfoToken === undefined ? {} : { geoIpinfoToken: input.ipinfoToken || null }),
  });
  cooldown.clear();
}

type Provider = "ipapi.co" | "ipinfo.io";
export type GeoFailure = "limited" | "network" | "empty" | "format" | "auth" | "disabled" | "private" | "failed";
export class GeoError extends Error {
  constructor(readonly reason: GeoFailure) { super(reason); }
}
const cooldown = new Map<Provider, { until: number; reason: GeoFailure }>();

function coordinate(value: unknown, bound: number) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?\d+(\.\d+)?$/.test(value.trim()))) {
    throw new GeoError(value == null || value === "" ? "empty" : "format");
  }
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > bound) throw new GeoError("format");
  return Math.round(n * 1_000_000);
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 120) || null : null;
}

function decode(provider: Provider, ip: string, data: any) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new GeoError("format");
  if (data.error || data.bogon) throw new GeoError(/rate|quota|limit/i.test(text(data.reason) ?? "") ? "limited" : "empty");
  if (data.ip && data.ip !== ip) throw new GeoError("format");
  const code = text(provider === "ipinfo.io" ? data.country : data.country_code)?.toUpperCase();
  if (!code) throw new GeoError("empty");
  if (!geoCountryCodes.includes(code)) throw new GeoError("format");
  const parts = provider === "ipinfo.io" ? text(data.loc)?.split(",") : [data.latitude, data.longitude];
  if (!parts) throw new GeoError("empty");
  if (parts.length !== 2) throw new GeoError("format");
  const latitude = coordinate(parts[0], 90);
  const longitude = coordinate(parts[1], 180);
  if (!latitude && !longitude) throw new GeoError("empty");
  return {
    geoProvider: provider,
    geoCountryCode: code,
    geoCountryName: text(data.country_name) ?? new Intl.DisplayNames(["zh-CN"], { type: "region" }).of(code) ?? code,
    geoRegion: text(data.region),
    geoCity: text(data.city),
    geoLatitudeMicro: latitude,
    geoLongitudeMicro: longitude,
    geoUpdatedAt: new Date(),
  };
}

async function requestProvider(provider: Provider, address: string, token?: string | null) {
  const url = new URL(`https://${provider}/${address}/json${provider === "ipapi.co" ? "/" : ""}`);
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "Forwardmax" };
  if (token && provider === "ipapi.co") url.searchParams.set("key", token);
  if (token && provider === "ipinfo.io") headers.Authorization = `Bearer ${token}`;
  // No redirects, no untrusted base URLs, and never log the request/response or exception text.
  const payload = await new Promise<string>((resolve, reject) => {
    const req = https.request(url, { family: 4, headers, signal: AbortSignal.timeout(4000) }, async response => {
      const status = response.statusCode ?? 502;
      if (status !== 200) {
        response.destroy();
        reject(new GeoError(status === 429 ? "limited" : status === 401 || status === 403 ? "auth" :
          status === 404 || status === 204 ? "empty" : "network"));
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 64_000) throw new GeoError("format");
          chunks.push(chunk);
        }
        resolve(Buffer.concat(chunks).toString("utf8"));
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end();
  });
  let data;
  try { data = JSON.parse(payload); } catch { throw new GeoError("format"); }
  return decode(provider, address, data);
}

export async function fetchHostGeo(address: string) {
  if (!isIPv4(address)) throw new GeoError("private");
  let failure: GeoFailure = "disabled";
  for (const provider of ["ipapi.co", "ipinfo.io"] as const) {
    const paused = cooldown.get(provider);
    if (paused && paused.until > Date.now()) { failure = paused.reason; continue; }
    for (let attempt = 0; attempt < 2; attempt++) {
      const settings = await getSettings(settingKeys);
      if (!hostGeoEnabled(settings.hostGeoEnabled)) throw new GeoError("disabled");
      if (provider === "ipapi.co" ? settings.geoIpapiEnabled === "false" : settings.geoIpinfoEnabled !== "true") break;
      try {
        return await requestProvider(provider, address, provider === "ipapi.co" ? settings.geoIpapiToken : settings.geoIpinfoToken);
      } catch (error) {
        failure = error instanceof GeoError ? error.reason : "network";
        if (failure === "network" && !attempt) { await sleep(250 + Math.floor(Math.random() * 250)); continue; }
        if (failure !== "empty") {
          cooldown.set(provider, { until: Date.now() + (failure === "limited" || failure === "auth" ? 3_600_000 : 60_000), reason: failure });
        }
        break;
      }
    }
  }
  throw new GeoError(failure);
}
