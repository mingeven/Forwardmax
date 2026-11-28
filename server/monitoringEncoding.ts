import { gunzipSync } from "node:zlib";

export function decodeMonitoringPayload(body: { monitoringSample?: unknown; monitoringGzip?: unknown } | null | undefined): unknown {
  if (body?.monitoringSample !== undefined) return body.monitoringSample;
  const packed = body?.monitoringGzip;
  if (typeof packed !== "string" || packed.length === 0 || packed.length > 128 * 1024 ||
    packed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(packed)) return undefined;
  try { return JSON.parse(gunzipSync(Buffer.from(packed, "base64"), { maxOutputLength: 256 * 1024 }).toString("utf8")); }
  catch { return undefined; }
}
