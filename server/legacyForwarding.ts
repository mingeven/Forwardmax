import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { quoteIdentifier as q } from "./dbCompat";
import { executeRaw, queryRaw } from "./dbRuntime";
import { removeProxyDns } from "./httpsProxyDomains";
import { withKeyedTaskLock } from "./keyedTaskLock";

export const legacyProtocols = ["reality", "hysteria"] as const;
type Protocol = typeof legacyProtocols[number];
const key = z.string().regex(/^[a-f0-9]{32}$/);
const acknowledgement = z.object({ id: key, revision: z.number().int().positive(), phase: z.string() });
const ruleTable = (protocol: Protocol) => q(protocol + "_rules");
const resourceTable = (protocol: Protocol) => q(protocol + "_resources");
const outstanding = () => `${q("retiredAt")} IS NULL`;
const hostWhere = () => `${q("hostId")} = ?`;

type LegacyRule = { ruleKey: string; hostId: number; name: string; revision: number; state: string; retiredAt: number | null; port: number; hopPorts?: number };
type LegacyResource = { id: number; hostId: number; name: string; serverName: string; platformDomainId?: number; publicIp?: string; resourceKey?: string; dnsRecordId?: string };

async function legacyRules(protocol: Protocol, where: string, args: unknown[]) {
  const hop = protocol === "hysteria" ? `, ${q("hopPorts")}` : "";
  return queryRaw<LegacyRule>(`SELECT ${["ruleKey", "hostId", "name", "revision", "state", "retiredAt", "port"].map(q).join(",")}${hop}
    FROM ${ruleTable(protocol)} WHERE ${where}`, args);
}

export async function legacyForwardingStatus() {
  const rows = await Promise.all(legacyProtocols.map(async protocol => {
    const [rules, resources] = await Promise.all([
      legacyRules(protocol, outstanding(), []),
      queryRaw<LegacyResource>(`SELECT id, ${q("hostId")}, name, ${q("serverName")} FROM ${resourceTable(protocol)} WHERE ${outstanding()}`, []),
    ]);
    return {
      rules: rules.map(({ ruleKey, hostId, name, state, port, hopPorts }) => ({ protocol, ruleKey, hostId, name, state, port, hopPorts })),
      resources: resources.map(({ id, hostId, name, serverName }) => ({ protocol, id, hostId, name, serverName })),
    };
  }));
  return { rules: rows.flatMap(row => row.rules), resources: rows.flatMap(row => row.resources) };
}

export async function hasLegacyForwardingHost(hostId: number, includeResources = true) {
  for (const protocol of legacyProtocols) {
    const [rule] = await queryRaw(`SELECT id FROM ${ruleTable(protocol)} WHERE ${hostWhere()} AND ${outstanding()} LIMIT 1`, [hostId]);
    if (rule) return true;
    if (includeResources) {
      const [resource] = await queryRaw(`SELECT id FROM ${resourceTable(protocol)} WHERE ${hostWhere()} AND ${outstanding()} LIMIT 1`, [hostId]);
      if (resource) return true;
    }
  }
  return false;
}

export async function legacyHysteriaDomainExists(domain: string) {
  const [row] = await queryRaw(`SELECT id FROM ${resourceTable("hysteria")} WHERE ${q("serverName")} = ? AND ${outstanding()} LIMIT 1`, [domain]);
  return Boolean(row);
}

export async function retireLegacyRule(protocol: Protocol, id: string) {
  const where = `${q("ruleKey")} = ? AND ${outstanding()}`;
  await executeRaw(`UPDATE ${ruleTable(protocol)} SET ${q("state")} = 'delete', ${q("revision")} = ${q("revision")} + 1
    WHERE ${where} AND ${q("state")} <> 'delete'`, [id]);
}

export async function retireLegacyResource(protocol: Protocol, id: number) {
  const table = resourceTable(protocol);
  const load = async () => (await queryRaw<LegacyResource>(`SELECT * FROM ${table} WHERE id = ? AND ${outstanding()}`, [id]))[0];
  const first = await load();
  if (!first) return;
  await withKeyedTaskLock(`https-proxy-host:${first.hostId}`, async () => {
    const node = await load();
    if (!node) return;
    const [rule] = await queryRaw(`SELECT id FROM ${ruleTable(protocol)} WHERE ${q("resourceId")} = ? AND ${outstanding()} LIMIT 1`, [id]);
    if (rule) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请先等待关联规则收到 Agent 撤销回执。" });
    const archive = () => executeRaw(`UPDATE ${table} SET ${q("retiredAt")} = ? WHERE id = ? AND ${outstanding()}`, [Date.now(), id]);
    if (protocol === "hysteria" && node.platformDomainId) {
      await withKeyedTaskLock(`https-proxy-domain:${node.serverName}`, async () => {
        if (!node.resourceKey || !node.publicIp) throw new TRPCError({ code: "CONFLICT", message: "旧 DNS 记录缺少归属信息，请核对旧备份。" });
        await removeProxyDns({ dnsOwner: "hysteria", resourceKey: node.resourceKey, publicIp: node.publicIp,
          platformDomainId: Number(node.platformDomainId), domain: node.serverName, dnsRecordId: node.dnsRecordId ?? null });
        await archive();
      });
    } else await archive();
  });
}

export async function legacyRetirementPresence(hostId: number, body: { realityVersion?: unknown; hysteriaVersion?: unknown; realityReports?: unknown }) {
  if (body.realityVersion !== 1) return;
  const parsed = z.array(acknowledgement).max(32).safeParse(body.realityReports ?? []);
  if (!parsed.success) return;
  const reported = new Map(parsed.data.map(item => [item.id, item]));
  const rules: { id: string; revision: number; state: "delete" }[] = [];
  const forget: string[] = [];
  for (const protocol of legacyProtocols) {
    if (protocol === "hysteria" && body.hysteriaVersion !== 1) continue;
    const where = `${hostWhere()} AND ${q("state")} = 'delete'`;
    const reportedKeys = [...reported.keys()];
    const archiveFilter = reportedKeys.length ? ` OR ${q("ruleKey")} IN (${reportedKeys.map(() => "?").join(",")})` : "";
    for (const node of await legacyRules(protocol, `${where} AND (${outstanding()}${archiveFilter})`, [hostId, ...reportedKeys])) {
      const report = reported.get(node.ruleKey);
      const revision = Number(node.revision);
      if (report?.phase === "deleted" && report.revision === revision) {
        if (node.retiredAt === null) await executeRaw(`UPDATE ${ruleTable(protocol)} SET ${q("retiredAt")} = ? WHERE
          ${where} AND ${q("ruleKey")} = ? AND ${q("revision")} = ? AND ${outstanding()}`, [Date.now(), hostId, node.ruleKey, revision]);
        forget.push(node.ruleKey);
      } else if (node.retiredAt === null && rules.length < 32) {
        rules.push({ id: node.ruleKey, revision, state: "delete" });
      }
    }
  }
  return rules.length || forget.length ? { rules, forget } : undefined;
}
