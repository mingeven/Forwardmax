import { TRPCError } from "@trpc/server";
import { queryRaw } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";

export async function isPlatformAdministrator(user: { id: number; role: string }) {
  if (user.role !== "admin") return false;
  // The existing setup and administrator recovery flow use the first administrator.
  // Other administrator accounts do not inherit platform privileges.
  const [initial] = await queryRaw<{ id: number }>(
    `SELECT ${q("id")} FROM ${q("users")} WHERE ${q("role")} = ? ORDER BY ${q("id")} LIMIT 1`, ["admin"]);
  return Number(initial?.id) === user.id;
}

export async function requirePlatformAdministrator(user: { id: number; role: string }, impersonation: unknown) {
  if (impersonation || !await isPlatformAdministrator(user)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "仅初始超级管理员可以执行此操作。" });
  }
}
