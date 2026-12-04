import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { REALITY_MAX_RULES } from "../shared/reality";
import { setBoundedMapValue } from "./boundedCache";
import { quoteIdentifier as q } from "./dbCompat";
import { executeRaw, queryRaw } from "./dbRuntime";
import { ENV } from "./env";

export const realityKey = z.string().regex(/^[a-f0-9]{32}$/);
const phase = z.enum(["installing", "applying", "checking", "running", "error", "stopped", "deleted"]);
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
    "relay_unavailable", "xray_config", "xray_start", "probe_listener", "protocol_or_target", "xray_exit"]).optional(),
  usage: usage.optional(),
});
type Traffic = z.infer<typeof usage>;
type Report = z.infer<typeof report>;

export type RealityResource = {
  id: number; userId: number; hostId: number; name: string; coverIP: string; serverName: string; rateMbps: number;
};
export type RealityRule = {
  id: number; ruleKey: string; userId: number; hostId: number; resourceId: number; name: string;
  publicIp: string; port: number; targetIP: string; targetPort: number; credential: string;
  revision: number; state: "enabled" | "stopped" | "delete"; usage: string | null; usageAt: number | null;
};

export const resources = (condition: string, params: unknown[] = []) =>
  queryRaw<RealityResource>(`SELECT * FROM ${q("reality_resources")} ${condition}`, params);
export const rules = (condition: string, params: unknown[] = []) =>
  queryRaw<RealityRule>(`SELECT * FROM ${q("reality_rules")} ${condition}`, params);

const keys = z.object({
  uuid: z.string().uuid(),
  privateKey: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  publicKey: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  shortID: z.string().regex(/^[a-f0-9]{16}$/),
});
const cipherKey = createHash("sha256").update("forwardmax-reality-v1:").update(ENV.cookieSecret).digest();

export function createRealityCredential(id: string) {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const key = keys.parse({
    uuid: randomUUID(), privateKey: privateKey.export({ format: "jwk" }).d,
    publicKey: publicKey.export({ format: "jwk" }).x, shortID: randomBytes(8).toString("hex"),
  });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey, iv);
  cipher.setAAD(Buffer.from(id, "hex"));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(key)), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}

export function realityCredential(node: Pick<RealityRule, "ruleKey" | "credential">) {
  try {
    const [iv, tag, body] = node.credential.split(".").map(value => Buffer.from(value, "base64url"));
    const cipher = createDecipheriv("aes-256-gcm", cipherKey, iv);
    cipher.setAAD(Buffer.from(node.ruleKey, "hex"));
    cipher.setAuthTag(tag);
    return keys.parse(JSON.parse(Buffer.concat([cipher.update(body), cipher.final()]).toString("utf8")));
  } catch {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "无法读取凭据，请核对数据库和主控加密密钥。" });
  }
}

const capability = new Map<number, number>();
const live = new Map<string, { at: number; sampleAt: number; report: Report }>();
const freshness = 35_000;

export function realityAgentAvailable(hostId: number) {
  return Date.now() - (capability.get(hostId) ?? 0) < freshness;
}

function storedUsage(rule: RealityRule) {
  try { return usage.parse(JSON.parse(rule.usage ?? "null")); }
  catch { return null; }
}

export function realityView(rule: RealityRule, now = Date.now()) {
  const online = realityAgentAvailable(Number(rule.hostId));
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
    rx: online ? sample?.rx ?? null : null,
    tx: online ? sample?.tx ?? null : null,
    connections: online ? sample?.connections ?? null : null,
    today: history?.day === date ? history.today : null,
    month: history?.month === date.slice(0, 7) ? history.thisMonth : null,
    peak: history?.peak ?? null,
    lastReport: current?.at ?? (rule.usageAt ? Number(rule.usageAt) : null),
  };
}

export async function realityPresence(hostId: number, body: { realityVersion?: unknown; realityReports?: unknown }) {
  if (body.realityVersion !== 1) return;
  setBoundedMapValue(capability, hostId, Date.now(), 8192);
  const incoming = z.array(report).max(REALITY_MAX_RULES * 2).safeParse(body.realityReports ?? []);
  if (!incoming.success) return;
  const currentRules = await rules(`WHERE ${q("hostId")} = ?`, [hostId]);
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
      await executeRaw(`DELETE FROM ${q("reality_rules")} WHERE ${q("hostId")} = ? AND ${q("ruleKey")} = ? AND ${q("revision")} = ?`,
        [hostId, item.id, item.revision]);
      live.delete(item.id);
      forget.push(item.id);
      continue;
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
      await executeRaw(`UPDATE ${q("reality_rules")} SET ${q("usage")} = ?, ${q("usageAt")} = ? WHERE ${q("ruleKey")} = ? AND ${q("revision")} = ?`,
        [JSON.stringify(persisted), now, item.id, item.revision]);
    }
  }
  const pending = currentRules.filter(row => !byReport.has(row.ruleKey));
  if (!pending.length && !forget.length) return;
  const configs = pending.some(row => row.state !== "delete")
    ? await resources(`WHERE ${q("hostId")} = ?`, [hostId]) : [];
  const desired = pending.flatMap(row => {
    const base = { id: row.ruleKey, revision: Number(row.revision), state: row.state };
    if (row.state === "delete" || row.state === "stopped") return [base];
    const resource = configs.find(value => Number(value.id) === Number(row.resourceId) && Number(value.userId) === Number(row.userId));
    if (!resource) return [];
    try {
      const keys = realityCredential(row);
      return [{ ...base, hostIP: row.publicIp, port: Number(row.port), targetIP: row.targetIP, targetPort: Number(row.targetPort),
        coverIP: resource.coverIP, serverName: resource.serverName, rateMbps: Number(resource.rateMbps),
        uuid: keys.uuid, privateKey: keys.privateKey, shortID: keys.shortID }];
    } catch {
      setBoundedMapValue(live, row.ruleKey, { at: Date.now(), sampleAt: 0, report: {
        id: row.ruleKey, revision: Number(row.revision), phase: "error", error: "invalid_config",
      } }, 8192);
      return [];
    }
  });
  return { rules: desired, forget };
}
