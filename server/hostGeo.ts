import dns from "node:dns/promises";
import net from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { hosts } from "../drizzle/schema";
import { activeClientEntries } from "../shared/clientEntryAddresses";
import type { HostGeoEdit } from "../shared/hostGeo";
import { fetchHostGeo, GeoError, geoCacheDays, hostGeoEnabled, type GeoFailure } from "./hostGeoProviders";
export { hostGeoEnabled };
import * as db from "./db";
import { executeRaw, queryRaw, getDatabaseKind } from "./dbRuntime";
import { quoteIdentifier } from "./dbCompat";
import { deleteExpiredHistoryRows } from "./repositories/historyRetention";

const DAY_MS = 86_400_000;
const ADDRESS_GEO_STALE_MS = 60 * DAY_MS;
const ADDRESS_GEO_NEGATIVE_CACHE_MS = 30 * 60 * 1000;
const MAX_ADDRESS_GEO_CACHE_ENTRIES = 4096;

const refreshingHostIds = new Set<number>();
const refreshAfter = new Map<number, { key: string; until: number }>();
const maxConcurrentGeo = 6;
let manualRefreshRunning = false;

export function hostGeoStatus(host: any, enabled: boolean) {
  if (host.geoSource === "manual") return "manual";
  const key = pickLookupAddress(host).toLowerCase();
  if (host.geoLatitudeMicro != null && host.geoLongitudeMicro != null) {
    return !enabled || host.geoFailure || host.geoSource !== "auto" ? "cached" : "auto";
  }
  if (!enabled) return "disabled";
  if (!key || (net.isIP(key) && (!net.isIPv4(key) || isPrivateAddress(key)))) return "private";
  if (refreshingHostIds.has(Number(host.id)) || addressGeoInflight.has(key)) return "querying";
  const cached = addressGeoCache.get(key);
  return cached && cached.expiresAt > Date.now() && !cached.value ? cached.failure ?? "failed" : host.geoFailure || "waiting";
}
const addressGeoCache = new Map<string, AddressGeoCacheEntry>();
const addressGeoInflight = new Map<string, Promise<AddressGeoLookupResult | null>>();
// Locale detection only reuses an existing cache entry. It must never initiate
// a geo lookup, access the database, or send a visitor's IP to a third party.
export function cachedAddressCountry(address: string): string | null {
  const key = address.replace(/^::ffff:/i, "").toLowerCase();
  if (!net.isIP(key)) return null;
  const cached = addressGeoCache.get(key);
  return cached && cached.expiresAt > Date.now() ? cached.value?.geoCountryCode ?? null : null;
}


type AddressGeoCacheEntry = {
  freshUntil: number;
  expiresAt: number;
  value: AddressGeoLookupResult | null;
  failure?: GeoFailure;
};

function setAddressGeoCache(key: string, entry: AddressGeoCacheEntry) {
  addressGeoCache.delete(key);
  addressGeoCache.set(key, entry);
  while (addressGeoCache.size > MAX_ADDRESS_GEO_CACHE_ENTRIES) {
    const oldest = addressGeoCache.keys().next().value;
    if (!oldest) break;
    addressGeoCache.delete(oldest);
  }
}

export type AddressGeoLookupResult = {
  address: string;
  resolvedAddress: string;
  geoCountryCode: string;
  geoCountryName: string | null;
  geoRegion: string | null;
  geoCity: string | null;
  geoProvider: string;
  geoSource: "auto" | "cached";
  geoFailure: GeoFailure | null;
  geoEmoji: string | null;
  geoLatitudeMicro: number | null;
  geoLongitudeMicro: number | null;
  geoUpdatedAt: Date;
};

function countryCodeToEmoji(countryCode: string | null | undefined) {
  const code = String(countryCode || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return "";
  return Array.from(code)
    .map((char) => String.fromCodePoint(0x1f1e6 + char.charCodeAt(0) - 65))
    .join("");
}

function toTime(value: unknown) {
  if (!value) return 0;
  const time = new Date(value as any).getTime();
  return Number.isFinite(time) ? time : 0;
}

function epochSeconds(value = new Date()) {
  return Math.floor(value.getTime() / 1000);
}

function rowDate(value: unknown) {
  if (value instanceof Date) return value;
  const num = Number(value || 0);
  if (Number.isFinite(num) && num > 0) return new Date(num * 1000);
  const parsed = new Date(value as any);
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

function cacheResultFromRow(row: any): AddressGeoLookupResult | null {
  const countryCode = String(row?.geoCountryCode || "").trim().toUpperCase();
  const resolvedAddress = String(row?.resolvedAddress || "").trim();
  const address = String(row?.address || resolvedAddress || "").trim();
  if (!countryCode || !net.isIPv4(resolvedAddress) || !address || row.geoLatitudeMicro == null || row.geoLongitudeMicro == null
    || !Number.isFinite(Number(row.geoLatitudeMicro)) || !Number.isFinite(Number(row.geoLongitudeMicro))
    || Math.abs(row.geoLatitudeMicro) > 90e6 || Math.abs(row.geoLongitudeMicro) > 180e6
    || (!Number(row.geoLatitudeMicro) && !Number(row.geoLongitudeMicro))) return null;
  return {
    address,
    resolvedAddress,
    geoCountryCode: countryCode,
    geoCountryName: String(row?.geoCountryName || "").trim() || null,
    geoRegion: String(row?.geoRegion || "").trim() || null,
    geoCity: row.geoCity || null,
    geoSource: "cached",
    geoProvider: row.provider || "ipapi.co",
    geoFailure: row.geoFailure || null,
    geoEmoji: String(row?.geoEmoji || "").trim() || countryCodeToEmoji(countryCode) || null,
    geoLatitudeMicro: row?.geoLatitudeMicro == null ? null : Number(row.geoLatitudeMicro),
    geoLongitudeMicro: row?.geoLongitudeMicro == null ? null : Number(row.geoLongitudeMicro),
    geoUpdatedAt: rowDate(row?.fetchedAt || row?.geoUpdatedAt),
  };
}

function isRefreshDue(host: any, days: number) {
  if (!host?.geoCountryCode && !host?.geoCountryName && !host?.geoEmoji) return true;
  if (host?.geoLatitudeMicro == null || host?.geoLongitudeMicro == null) return true;
  const updatedAt = toTime(host?.geoUpdatedAt);
  return !updatedAt || Date.now() - updatedAt >= days * DAY_MS;
}

export function pickLookupAddress(host: any) {
  const candidates = [host?.ipv4, host?.ip, host?.entryIp];
  if (host?.clientEntryAddresses) candidates.push(...activeClientEntries(host.clientEntryAddresses).map(row => row.address));
  for (const candidate of candidates) {
    const value = normalizeLookupAddress(candidate);
    if (!value || value.toLowerCase() === "unknown" || value.length > 253 || net.isIPv6(value)) continue;
    if (net.isIPv4(value) && isPrivateAddress(value)) continue;
    return value;
  }
  return "";
}

function normalizeLookupAddress(value: string) {
  const trimmed = String(value || "").trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1).trim();
  return trimmed;
}

function isPrivateIpv4(address: string) {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && ((b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isPrivateAddress(address: string) {
  return !net.isIPv4(address) || isPrivateIpv4(address);
}

async function resolveLookupAddress(address: string) {
  if (net.isIP(address)) return net.isIPv4(address) ? address : "";
  const results = await dns.lookup(address, { all: true, family: 4 });
  return results.find(result => !isPrivateAddress(result.address))?.address ?? "";
}

function cacheEntryFromRow(row: any, days: number): AddressGeoCacheEntry | null {
  const value = cacheResultFromRow(row);
  if (!value) return null;
  const fetchedAt = rowDate(row?.fetchedAt).getTime();
  const expiresAt = Number(row?.expiresAt || 0);
  return {
    freshUntil: fetchedAt > 0 ? fetchedAt + days * DAY_MS : Date.now(),
    expiresAt: expiresAt > 0 ? expiresAt * 1000 : Date.now() + ADDRESS_GEO_STALE_MS,
    value,
  };
}

async function readPersistentGeoCacheEntry(cacheKey: string, days: number) {
  const q = quoteIdentifier;
  const nowSec = epochSeconds();
  const rows = await queryRaw<any>(
    `SELECT ${q("address")}, ${q("resolvedAddress")}, ${q("geoCountryCode")}, ${q("geoCountryName")}, ${q("geoRegion")}, ${q("geoEmoji")}, ${q("geoCity")}, ${q("geoFailure")}, ${q("provider")}, ${q("geoLatitudeMicro")}, ${q("geoLongitudeMicro")}, ${q("fetchedAt")}, ${q("expiresAt")}
       FROM ${q("ip_geo_cache")}
      WHERE ${q("address")} = ? AND ${q("expiresAt")} > ?
      LIMIT 1`,
    [cacheKey, nowSec],
  ).catch(() => []);
  const entry = cacheEntryFromRow(rows[0], days);
  if (entry) setAddressGeoCache(cacheKey, entry);
  return entry;
}

async function writePersistentGeoCache(cacheKey: string, value: AddressGeoLookupResult) {
  const nowSec = epochSeconds(value.geoUpdatedAt);
  const expiresAt = nowSec + ADDRESS_GEO_STALE_MS / 1000;
  const q = quoteIdentifier;
  const table = q("ip_geo_cache");
  const columns = [
    "address",
    "resolvedAddress",
    "geoCountryCode",
    "geoCountryName",
    "geoRegion",
    "geoCity",
    "geoFailure",
    "geoEmoji",
    "geoLatitudeMicro",
    "geoLongitudeMicro",
    "provider",
    "fetchedAt",
    "expiresAt",
  ];
  const params = [
    cacheKey,
    value.resolvedAddress,
    value.geoCountryCode,
    value.geoCountryName,
    value.geoRegion,
    value.geoCity,
    value.geoFailure,
    value.geoEmoji,
    value.geoLatitudeMicro,
    value.geoLongitudeMicro,
    value.geoProvider,
    nowSec,
    expiresAt,
  ];
  const mysql = getDatabaseKind() === "mysql";
  const conflict = mysql ? "ON DUPLICATE KEY UPDATE" : `ON CONFLICT (${q("address")}) DO UPDATE SET`;
  const update = columns.slice(1).map(q).map(name => `${name}=${mysql ? `VALUES(${name})` : `excluded.${name}`}`).join(", ");
  await executeRaw(
    `INSERT INTO ${table} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ${conflict} ${update}`,
    params,
  ).catch(() => undefined);
}

export async function cleanOldAddressGeoCache() {
  const cutoff = epochSeconds(new Date(Date.now() - ADDRESS_GEO_STALE_MS));
  await deleteExpiredHistoryRows("ip_geo_cache", "expiresAt", cutoff + 1);
}

async function lookupAddressGeoUncached(normalized: string, key: string, force: boolean): Promise<AddressGeoLookupResult | null> {
  const settings = await db.getSettings(["hostGeoEnabled", "hostGeoCacheDays"]);
  const days = geoCacheDays(settings.hostGeoCacheDays);
  const stale = await readPersistentGeoCacheEntry(key, days) ?? addressGeoCache.get(key);
  if (!force && stale && stale.freshUntil > Date.now()) return stale.value;
  if (!hostGeoEnabled(settings.hostGeoEnabled)) return stale?.value ?? null;
  let fallback = stale?.value;
  try {
    const ip = await resolveLookupAddress(normalized);
    if (!ip || isPrivateAddress(ip)) throw new GeoError("private");
    if (ip !== key) {
      const entry = await readPersistentGeoCacheEntry(ip, days);
      // An expired hostname that now points elsewhere must not inherit the old IP's position.
      fallback = entry?.value ? { ...entry.value, address: normalized } : fallback?.resolvedAddress === ip ? fallback : null;
      if (!force && entry?.value && entry.freshUntil > Date.now() && fallback) {
        setAddressGeoCache(key, { ...entry, value: fallback });
        await writePersistentGeoCache(key, fallback);
        return fallback;
      }
    }
    const geo = await fetchHostGeo(ip);
    const value: AddressGeoLookupResult = {
      ...geo, address: normalized, resolvedAddress: ip, geoSource: "auto", geoFailure: null,
      geoEmoji: countryCodeToEmoji(geo.geoCountryCode) || null,
    };
    const entry = { freshUntil: Date.now() + days * DAY_MS, expiresAt: Date.now() + ADDRESS_GEO_STALE_MS };
    const cached = { ...value, geoSource: "cached" as const };
    setAddressGeoCache(key, { ...entry, value: cached });
    await writePersistentGeoCache(key, value);
    if (ip !== key) {
      const resolved = { ...cached, address: ip };
      setAddressGeoCache(ip, { ...entry, value: resolved });
      await writePersistentGeoCache(ip, resolved);
    }
    return value;
  } catch (error) {
    const failure = error instanceof GeoError ? error.reason : "failed";
    const until = Date.now() + ADDRESS_GEO_NEGATIVE_CACHE_MS;
    if (fallback && failure !== "private") {
      const value = { ...fallback, geoSource: "cached" as const, geoFailure: failure };
      setAddressGeoCache(key, { freshUntil: until, expiresAt: Math.max(until, stale?.expiresAt ?? 0), value, failure });
      await writePersistentGeoCache(key, value);
      return value;
    }
    setAddressGeoCache(key, { freshUntil: until, expiresAt: until, value: null, failure });
    return null;
  }
}

export async function lookupAddressGeo(address: string, force = false): Promise<AddressGeoLookupResult | null> {
  const normalized = normalizeLookupAddress(address);
  if (!normalized || normalized.length > 253 || net.isIPv6(normalized)) return null;
  const key = normalized.toLowerCase();
  const cached = addressGeoCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now() && cached.freshUntil > Date.now()) return cached.value;
  const inflight = addressGeoInflight.get(key);
  if (inflight) return inflight;
  if (addressGeoInflight.size >= maxConcurrentGeo) return cached?.value ?? null;
  const promise = lookupAddressGeoUncached(normalized, key, force)
    .catch(() => cached?.value ?? null)
    .finally(() => { addressGeoInflight.delete(key); });
  addressGeoInflight.set(key, promise);
  return promise;
}

export function clearGeoRefreshCache() {
  refreshAfter.clear();
  addressGeoCache.clear();
}

export async function editHostGeo(host: { id: number }, input: HostGeoEdit) {
  if (input.mode === "manual") {
    await db.updateHost(host.id, {
      geoCountryCode: input.country, geoCountryName: new Intl.DisplayNames(["zh-CN"], { type: "region" }).of(input.country) ?? input.country,
      geoRegion: input.region || null, geoCity: input.city || null, geoEmoji: countryCodeToEmoji(input.country),
      geoLatitudeMicro: Math.round(input.latitude * 1e6), geoLongitudeMicro: Math.round(input.longitude * 1e6),
      geoSource: "manual", geoUpdatedAt: new Date(), geoProvider: null, geoFailure: null,
    });
  } else {
    await db.updateHost(host.id, {
      geoSource: null, geoUpdatedAt: null, geoProvider: null, geoFailure: null,
      geoCountryCode: null, geoCountryName: null, geoRegion: null, geoCity: null,
      geoEmoji: null, geoLatitudeMicro: null, geoLongitudeMicro: null,
    });
    refreshAfter.delete(host.id);
    const current = await db.getHostById(host.id);
    if (current) void refreshHostGeo(current);
  }
}

export async function refreshHostGeo(host: any, force = false, days = 7) {
  const hostId = Number(host?.id) || 0;
  if (!hostId || host.geoSource === "manual" || refreshingHostIds.has(hostId) || refreshingHostIds.size >= maxConcurrentGeo) return;
  const address = pickLookupAddress(host);
  const previous = refreshAfter.get(hostId);
  if (!address || (!force && (!isRefreshDue(host, days) || (previous?.key === address && previous.until > Date.now())))) return;
  refreshAfter.delete(hostId);
  refreshAfter.set(hostId, { key: address, until: Date.now() + ADDRESS_GEO_NEGATIVE_CACHE_MS });
  if (refreshAfter.size > 4096) refreshAfter.delete(refreshAfter.keys().next().value!);
  refreshingHostIds.add(hostId);
  try {
    const geo = await lookupAddressGeo(address, force);
    const conn = await db.getDb();
    if (!conn) return;
    const patch = geo ? {
      geoCountryCode: geo.geoCountryCode, geoCountryName: geo.geoCountryName, geoRegion: geo.geoRegion, geoCity: geo.geoCity,
      geoEmoji: geo.geoEmoji, geoLatitudeMicro: geo.geoLatitudeMicro, geoLongitudeMicro: geo.geoLongitudeMicro,
      geoUpdatedAt: geo.geoUpdatedAt, geoSource: geo.geoSource, geoProvider: geo.geoProvider, geoFailure: geo.geoFailure,
    } : { geoFailure: addressGeoCache.get(address.toLowerCase())?.failure ?? "failed" };
    // Reject late responses after a concurrent IP change or a manual correction.
    await conn.update(hosts).set(patch).where(and(
      eq(hosts.id, hostId), sql`COALESCE(${hosts.geoSource}, '') <> 'manual'`,
      ...(["ipv4", "ip", "entryIp", "clientEntryAddresses"] as const).map(field =>
        sql`COALESCE(${hosts[field]}, '') = ${host[field] ?? ""}`),
    ));
  } catch {
    console.warn(`[HostGeo] refresh failed host=${hostId}`);
  } finally {
    refreshingHostIds.delete(hostId);
  }
}

export function scheduleHostGeoRefresh(hostRows: any[]) {
  void db.getSettings(["hostGeoEnabled", "hostGeoCacheDays"]).then(settings => {
    if (!hostGeoEnabled(settings.hostGeoEnabled)) return;
    for (const host of hostRows) {
      if (refreshingHostIds.size >= maxConcurrentGeo) break;
      void refreshHostGeo(host, false, geoCacheDays(settings.hostGeoCacheDays));
    }
  }).catch(() => {});
}

export function queueManualHostGeoRefresh(hostRows: any[]) {
  if (manualRefreshRunning) return false;
  manualRefreshRunning = true;
  void (async () => {
    for (const host of hostRows) {
      if (!hostGeoEnabled(await db.getSetting("hostGeoEnabled"))) break;
      await refreshHostGeo(host, true);
    }
  })().catch(() => {}).finally(() => { manualRefreshRunning = false; });
  return true;
}
