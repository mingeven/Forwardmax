import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { balancingId } from "../../shared/smartBalancing";

export const exitAuthorizationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export function publicExitIPv4(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99))) &&
    !(a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

const endpoint = z.string().max(21).refine(value => {
  const [ip, port, extra] = value.split(":");
  return extra === undefined && publicExitIPv4(ip) && /^[1-9]\d{0,4}$/.test(port ?? "") && Number(port) <= 65535;
});
const unique = <T>(rows: T[]) => new Set(rows).size === rows.length;

export const exitAuthorization = z.object({
  authorizationId: exitAuthorizationId,
  tunnels: z.array(z.object({
    tunnelId: balancingId, entryHostId: balancingId, deviceGroupId: balancingId,
    exits: z.array(z.object({ hostId: balancingId, endpoint }).strict()).min(2).max(32),
    rules: z.array(z.object({ id: balancingId, target: endpoint }).strict()).min(1).max(120),
  }).strict().refine(row => unique(row.exits.map(x => x.hostId)) && unique(row.exits.map(x => x.endpoint)) &&
    row.exits.every(x => x.hostId !== row.entryHostId) && unique(row.rules.map(x => x.id)))).min(1).max(8),
}).strict().refine(grant => unique(grant.tunnels.map(row => row.tunnelId)) &&
  unique(grant.tunnels.flatMap(row => row.rules.map(rule => rule.id))));

let loaded: { path: string; grant: z.infer<typeof exitAuthorization> | null } | undefined;
export function productionExitAuthorization() {
  const path = process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE;
  if (!path || !isAbsolute(path) || process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION === "1" ||
    process.env.FORWARDMAX_ISOLATED_EXIT_RESILIENCE === "1") return null;
  if (loaded?.path === path) return loaded.grant;
  let fd: number | undefined;
  let grant: z.infer<typeof exitAuthorization> | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (info.isFile() && info.uid === process.geteuid?.() && (info.mode & 0o077) === 0 && info.size <= 128 * 1024) {
      grant = exitAuthorization.parse(JSON.parse(readFileSync(fd, "utf8")));
    }
  } catch {
    console.warn("[ExitExecution] Production authorization could not be loaded");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  loaded = { path, grant };
  return grant;
}

export function exitExecutionProfile() {
  if (process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE) return productionExitAuthorization() ? "production" : null;
  return process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION === "1" ? "isolated" : null;
}
