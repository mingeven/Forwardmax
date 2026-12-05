import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { setBoundedMapValue } from "./boundedCache";

type Check = { address: string; serverName: string } | { address: string; port: number; count: number };
type Pending = { check: Check & { id: string }; finish: (success: boolean) => void };
const acknowledgements = z.array(z.object({ id: z.string().regex(/^[a-f0-9]{32}$/), ok: z.boolean() })).max(64);
const seen = new Map<number, number>();
const pending = new Map<number, Map<string, Pending>>();

export function realitySetupAvailable(hostId: number) {
  return Date.now() - (seen.get(hostId) ?? 0) < 35_000;
}

export function realitySetupPresence(hostId: number, body: { realitySetupVersion?: unknown; realitySetupResults?: unknown }) {
  if (body.realitySetupVersion !== 1) return [];
  setBoundedMapValue(seen, hostId, Date.now(), 8192);
  const host = pending.get(hostId);
  if (!host) return [];
  const results = acknowledgements.safeParse(body.realitySetupResults);
  if (results.success) {
    for (const result of results.data) host.get(result.id)?.finish(result.ok);
  }
  return Array.from(host.values(), item => item.check);
}

export async function checkRealitySetup(hostId: number, check: Check) {
  if (!realitySetupAvailable(hostId)) throw new TRPCError({
    code: "PRECONDITION_FAILED", message: "入口尚未上报新版 HTTPS 探测能力，请使用 Agent 2.2.228 或更新版本并等待上线。",
  });
  const host = pending.get(hostId) ?? new Map<string, Pending>();
  if (host.size >= 32 || (!pending.has(hostId) && pending.size >= 64)) throw new TRPCError({
    code: "TOO_MANY_REQUESTS", message: "入口探测繁忙，请稍后重试。",
  });
  pending.set(hostId, host);
  const id = randomBytes(16).toString("hex");
  return new Promise<boolean>((resolve, reject) => {
    function remove() {
      host.delete(id);
      if (host.size === 0) pending.delete(hostId);
    }
    const timer = setTimeout(() => {
      remove();
      reject(new TRPCError({ code: "TIMEOUT", message: "入口未及时完成探测，请检查 Agent 连接后重试。" }));
    }, 22_000);
    host.set(id, { check: { ...check, id }, finish: success => { clearTimeout(timer); remove(); resolve(success); } });
  });
}
