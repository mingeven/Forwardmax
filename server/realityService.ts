import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { REALITY_MAX_RULES, type EncryptedForwardProtocol } from "../shared/reality";
import { setBoundedMapValue } from "./boundedCache";
import { quoteIdentifier as q } from "./dbCompat";
import { executeRaw, queryRaw } from "./dbRuntime";
import { ENV } from "./env";
import { isPortUsedOnHost } from "./repositories/tunnelRepository";
import { realitySetupPresence } from "./realitySetup";

export const realityKey = z.string().regex(/^[a-f0-9]{32}$/);
const phase = z.enum(["installing", "applying", "certificate", "checking", "running", "error", "stopped", "deleted"]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const bandwidth = z.number().finite().nonnegative();
const usage = z.object({
  epoch: counter, at: counter, day: date, month: z.string().regex(/^\d{4}-\d{2}$/),
  in: counter, out: counter, today: counter, thisMonth: counter, peak: bandwidth, rx: bandwidth, tx: bandwidth,
  connections: z.number().int().min(0).max(256),
});
const report = z.object({
  id: realityKey, revision: z.number().int().positive(), phase,
  error: z.enum(["invalid_config", "state_storage", "component_unsupported", "component_storage", "component_https_required",
    "component_download", "component_checksum", "component_execution", "cover_tls", "listener_address", "listener_unavailable",
    "relay_unavailable", "xray_config", "xray_start", "probe_listener", "protocol_or_target", "xray_exit", "certificate_failed", "hysteria_start", "hysteria_exit"]).optional(),
  usage: usage.optional(),
  trust: z.object({ ca: z.string().max(4096).regex(/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/).optional(),
    caExpiresAt: counter.optional(), expiresAt: counter, fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional() }).optional(),
  observedUDPPorts: z.array(z.number().int().min(1).max(65535)).max(8).optional(),
  runtime: z.object({
    protocol: z.literal("vless-reality"), kernel: z.literal("Xray"), version: z.string().max(32),
    address: z.string().max(15), port: z.number().int().min(1).max(65535),
    configured: z.boolean(), started: z.boolean(), listening: z.boolean(),
    handshake: z.boolean(), targetConnected: z.boolean(),
  }).optional(),
});
type Traffic = z.infer<typeof usage>;
type Report = z.infer<typeof report>;

export type RealityResource = {
  id: number; userId: number; hostId: number; name: string; serverName: string; rateMbps: number;
  coverIP?: string; coverSiteId?: number | null; coverCheckedAt?: number | null;
  resourceKey?: string; publicIp?: string; platformDomainId?: number | null; dnsRecordId?: string | null;
  privateCA?: boolean; congestion?: "bbr" | "brutal"; sendMbps?: number; receiveMbps?: number;
  protocol: EncryptedForwardProtocol;
  enabled?: boolean | number;
};
export type RealityRule = {
  id: number; ruleKey: string; userId: number; hostId: number; resourceId: number; name: string;
  publicIp: string; port: number; targetIP: string; targetPort: number; credential: string;
  revision: number; state: "enabled" | "stopped" | "delete"; usage: string | null; usageAt: number | null;
  protocol: EncryptedForwardProtocol; reservedPort?: number | null;
  hopPorts?: number;
};

export const resourceTable = (protocol: EncryptedForwardProtocol) => protocol === "hysteria" ? "hysteria_resources" : "reality_resources";
export const ruleTable = (protocol: EncryptedForwardProtocol) => protocol === "hysteria" ? "hysteria_rules" : "reality_rules";

export async function resources(condition: string, params: unknown[] = [], protocol: EncryptedForwardProtocol = "reality") {
  const rows = await queryRaw<Omit<RealityResource, "protocol">>(`SELECT * FROM ${q(resourceTable(protocol))} ${condition}`, params);
  return rows.map(row => ({ ...row, protocol }));
}
export async function rules(condition: string, params: unknown[] = [], protocol: EncryptedForwardProtocol = "reality") {
  const rows = await queryRaw<Omit<RealityRule, "protocol">>(`SELECT * FROM ${q(ruleTable(protocol))} ${condition}`, params);
  return rows.map(row => ({ ...row, protocol }));
}

const keys = z.object({
  uuid: z.string().uuid(),
  privateKey: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  publicKey: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  shortID: z.string().regex(/^[a-f0-9]{16}$/),
});
const cipherKey = createHash("sha256").update("forwardmax-reality-v1:").update(ENV.cookieSecret).digest();

function seal(id: string, value: object) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey, iv);
  cipher.setAAD(Buffer.from(id, "hex"));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}

export function createRealityCredential(id: string) {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return seal(id, keys.parse({
    uuid: randomUUID(), privateKey: privateKey.export({ format: "jwk" }).d,
    publicKey: publicKey.export({ format: "jwk" }).x, shortID: randomBytes(8).toString("hex"),
  }));
}

export function createHysteriaCredential(id: string) {
  return seal(id, { password: randomBytes(32).toString("base64url") });
}

function readCredential<T>(node: Pick<RealityRule, "ruleKey" | "credential">, schema: z.ZodType<T>) {
  try {
    const [iv, tag, body] = node.credential.split(".").map(value => Buffer.from(value, "base64url"));
    const cipher = createDecipheriv("aes-256-gcm", cipherKey, iv);
    cipher.setAAD(Buffer.from(node.ruleKey, "hex"));
    cipher.setAuthTag(tag);
    return schema.parse(JSON.parse(Buffer.concat([cipher.update(body), cipher.final()]).toString("utf8")));
  } catch {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "无法读取凭据，请核对数据库和主控加密密钥。" });
  }
}

export const realityCredential = (node: Pick<RealityRule, "ruleKey" | "credential">) => readCredential(node, keys);
const hysteriaKey = z.object({ password: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) });
export const hysteriaCredential = (node: Pick<RealityRule, "ruleKey" | "credential">) => readCredential(node, hysteriaKey);

const capability = new Map<number, number>();
const hysteriaCapability = new Map<number, number>();
const enrollment = new Map<number, { at: number; authorized: boolean }>();
const live = new Map<string, { at: number; sampleAt: number; report: Report }>();
const freshness = 35_000;

export function recordRealityEnrollment(hostId: number, authorized: boolean) {
  setBoundedMapValue(enrollment, hostId, { at: Date.now(), authorized }, 8192);
}

export function realityEnrollment(hostId: number) {
  const attempt = enrollment.get(hostId);
  return attempt && Date.now() - attempt.at < freshness ? attempt.authorized : null;
}

export function realityAgentAvailable(hostId: number, protocol: EncryptedForwardProtocol = "reality") {
  const registry = protocol === "hysteria" ? hysteriaCapability : capability;
  return Date.now() - (registry.get(hostId) ?? 0) < freshness;
}

function storedUsage(rule: RealityRule) {
  try { return usage.parse(JSON.parse(rule.usage ?? "null")); }
  catch { return null; }
}

export function realityView(rule: RealityRule, now = Date.now()) {
  const online = realityAgentAvailable(Number(rule.hostId), rule.protocol);
  const telemetry = live.get(rule.ruleKey);
  const current = telemetry && now - telemetry.at < freshness &&
    Number(rule.revision) === telemetry.report.revision ? telemetry : undefined;
  const sample = current && now - current.sampleAt < freshness ? current.report.usage : undefined;
  const history = sample ?? storedUsage(rule);
  // Agent timestamps are recorded for operators. Freshness uses receipt time
  // and the monotonic progression of the Agent sample.
  const date = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
  return {
    phase: !online ? "offline" : current?.report.phase ?? "queued",
    error: online ? current?.report.error : undefined,
    runtime: online && rule.protocol === "reality" ? current?.report.runtime ?? null : null,
    rx: online ? sample?.rx ?? null : null,
    tx: online ? sample?.tx ?? null : null,
    connections: online ? sample?.connections ?? null : null,
    today: history?.day === date ? history.today : null,
    month: history?.month === date.slice(0, 7) ? history.thisMonth : null,
    total: history ? history.in + history.out : null,
    peak: history?.peak ?? null,
    lastReport: current?.at ?? (rule.usageAt ? Number(rule.usageAt) : null),
    certificateExpiresAt: current?.report.trust?.expiresAt ?? null,
    observedUDPPorts: current?.report.observedUDPPorts?.filter(port => port >= Number(rule.port) && port < Number(rule.port) + Number(rule.hopPorts ?? 0)) ?? [],
  };
}

export function hysteriaTrust(rule: RealityRule) {
  const current = live.get(rule.ruleKey);
  return current?.report.revision === Number(rule.revision) && Date.now() - current.at < freshness ? current.report.trust : undefined;
}

export async function realityPresence(hostId: number, body: { realityVersion?: unknown; realityReports?: unknown; hysteriaVersion?: unknown;
  realitySetupVersion?: unknown; realitySetupResults?: unknown }) {
  if (body.realityVersion !== 1) return;
  const checks = realitySetupPresence(hostId, body);
  setBoundedMapValue(capability, hostId, Date.now(), 8192);
  const hasHysteria = body.hysteriaVersion === 1;
  if (hasHysteria) setBoundedMapValue(hysteriaCapability, hostId, Date.now(), 8192);
  else hysteriaCapability.delete(hostId);
  const incoming = z.array(report).max(REALITY_MAX_RULES * 2).safeParse(body.realityReports ?? []);
  if (!incoming.success) return;
  const condition = `WHERE ${q("hostId")} = ?`;
  const byProtocol = await Promise.all([
    rules(condition, [hostId]),
    hasHysteria ? rules(condition, [hostId], "hysteria") : [],
  ]);
  const currentRules = byProtocol.flat();
  const byKey = new Map(currentRules.map(row => [row.ruleKey, row]));
  const forget: string[] = [];
  const byReport = new Map<string, Report>();
  for (const item of incoming.data) {
    const row = byKey.get(item.id);
    if (!row) {
      if (item.phase === "deleted") forget.push(item.id);
      continue;
    }
    if (item.revision !== Number(row.revision) || (item.phase === "deleted" && row.state !== "delete")) continue;
    byReport.set(item.id, item);
    if (row.state === "delete" && item.phase === "deleted") {
      await executeRaw(`DELETE FROM ${q(ruleTable(row.protocol))} WHERE ${q("hostId")} = ? AND ${q("ruleKey")} = ? AND ${q("revision")} = ?`,
        [hostId, item.id, item.revision]);
      live.delete(item.id);
      forget.push(item.id);
      continue;
    }
    if (row.protocol === "hysteria" && item.phase === "stopped" && row.state === "stopped" && row.reservedPort !== null) {
      await executeRaw(`UPDATE ${q(ruleTable(row.protocol))} SET ${q("reservedPort")} = NULL
        WHERE ${q("ruleKey")} = ? AND ${q("revision")} = ?`, [item.id, item.revision]);
    }
    const now = Date.now();
    const telemetry = item.phase === "running" ? item.usage : undefined;
    const prior = live.get(item.id);
    const accepted = telemetry && (!prior?.report.usage || telemetry.epoch !== prior.report.usage.epoch ||
      telemetry.at > prior.report.usage.at) ? telemetry : undefined;
    const previousSample = prior?.report.revision === item.revision && item.phase === "running"
      ? prior.report.usage : undefined;
    setBoundedMapValue(live, item.id, {
      at: now,
      sampleAt: accepted ? now : previousSample ? prior!.sampleAt : 0,
      report: { ...item, usage: accepted ?? previousSample },
    }, 8192);
    if (accepted && (now - Number(row.usageAt ?? 0) >= 60_000 || storedUsage(row)?.day !== accepted.day)) {
      const persisted: Traffic = { ...accepted, rx: 0, tx: 0, connections: 0 };
      await executeRaw(`UPDATE ${q(ruleTable(row.protocol))} SET ${q("usage")} = ?, ${q("usageAt")} = ? WHERE ${q("ruleKey")} = ? AND ${q("revision")} = ?`,
        [JSON.stringify(persisted), now, item.id, item.revision]);
    }
  }
  const pending = currentRules.filter(row => !byReport.has(row.ruleKey));
  if (!pending.length && !forget.length && !checks.length) return;
  const pendingEnabled = pending.filter(row => row.state === "enabled");
  const configs = (await Promise.all([
    pendingEnabled.some(row => row.protocol === "reality") ? resources(condition, [hostId]) : [],
    pendingEnabled.some(row => row.protocol === "hysteria") ? resources(condition, [hostId], "hysteria") : [],
  ])).flat();
  const hysteriaEnabled = pendingEnabled.some(row => row.protocol === "hysteria");
  const challengePorts = hysteriaEnabled ? await Promise.all([80, 443].map(port => isPortUsedOnHost(hostId, port, undefined, "tcp"))) : [];
  const desired = pending.flatMap(row => {
    const base = { id: row.ruleKey, revision: Number(row.revision), state: row.state };
    if (row.state !== "enabled") return [base];
    const resource = configs.find(value => value.protocol === row.protocol &&
      Number(value.id) === Number(row.resourceId) && Number(value.userId) === Number(row.userId));
    if (!resource || resource.enabled === false || resource.enabled === 0) return [];
    try {
      const spec = { ...base, hostIP: row.publicIp, port: Number(row.port), targetIP: row.targetIP, targetPort: Number(row.targetPort),
        serverName: resource.serverName, rateMbps: Number(resource.rateMbps) };
      if (row.protocol === "hysteria") {
        if ((resource.privateCA || resource.congestion || row.hopPorts) && body.realitySetupVersion !== 1) return [];
        return [{ ...spec, protocol: row.protocol, resourceKey: resource.resourceKey, ...hysteriaCredential(row),
          allowHTTP: challengePorts[0] === false, allowTLS: challengePorts[1] === false,
          privateCA: Boolean(resource.privateCA), hopPorts: Number(row.hopPorts ?? 0), congestion: resource.congestion || "",
          sendMbps: Number(resource.sendMbps ?? 0), receiveMbps: Number(resource.receiveMbps ?? 0) }];
      }
      const keys = realityCredential(row);
      return [{ ...spec, coverIP: resource.coverIP, uuid: keys.uuid, privateKey: keys.privateKey, shortID: keys.shortID }];
    } catch {
      setBoundedMapValue(live, row.ruleKey, { at: Date.now(), sampleAt: 0, report: {
        id: row.ruleKey, revision: Number(row.revision), phase: "error", error: "invalid_config",
      } }, 8192);
      return [];
    }
  });
  return { rules: desired, forget, ...(checks.length && { checks }) };
}
