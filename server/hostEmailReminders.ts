import { createHash } from "node:crypto";
import * as db from "./db";
import { executeRaw, queryRaw } from "./dbRuntime";
import { boolLiteral, quoteIdentifier as q } from "./dbCompat";
import { getEmailConfig, parseAdminCopyRecipients, sendMail, type MailPayload } from "./email";
import type { Host } from "../drizzle/schema";
import { BILLING_TIME_ZONE } from "../shared/billingTime";
import { hostTrafficUsageBytes } from "../shared/hostTrafficPolicy";

const day = 86_400_000;
const fmt = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", timeZone: BILLING_TIME_ZONE });

function amount(bytes: number) {
  const index = bytes > 0 ? Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024))) : 0;
  return `${(bytes / 1024 ** index).toFixed(index ? 2 : 0)} ${["B", "KB", "MB", "GB", "TB"][index]}`;
}

export function hostEmailEvents(host: Host, traffic: { bytesIn?: unknown; bytesOut?: unknown } | undefined, now: number, panelUrl: string) {
  const events: Array<{ key: string; subject: string; text: string }> = [];
  const name = String(host.name).replace(/[\r\n]/g, " ");
  const suffix = `\n面板管理入口：${panelUrl || "请打开面板的主机管理"}\n生成时间：${fmt.format(now)}`;
  const limit = Number(host.trafficLimit);
  const used = traffic ? hostTrafficUsageBytes(traffic, host.trafficMeasureMode) : null;
  const left = limit > 0 && used !== null ? Math.max(0, limit - used) : null;
  const expiry = host.stoppedAt ? new Date(host.stoppedAt).getTime() : 0;
  const daysLeft = Math.ceil((expiry - now) / day);
  if (host.emailRenewalReminderEnabled && expiry >= now && daysLeft <= Number(host.renewalReminderDays)) {
    const renewal = host.renewalCostCents == null ? "" : `\n续费：${(Number(host.renewalCostCents) / 100).toFixed(2)} ${host.renewalCurrency || ""}`;
    events.push({
      key: `renewal:${host.id}:${expiry}`, subject: `【Forwardmax】服务器即将到期 — ${name}`,
      text: `主机：${name}\n到期：${fmt.format(expiry)}\n剩余：${daysLeft} 天${renewal}${left === null ? "" : `\n套餐剩余：${amount(left)}`}${suffix}`,
    });
  }
  const threshold = Number(host.trafficAlertThresholdPercent);
  if (host.emailTrafficAlertEnabled && used !== null && left !== null && left / limit * 100 <= threshold) {
    // Host traffic counters and the existing manual/automatic reset share this epoch.
    const cycle = new Date(host.lastTrafficReset ?? host.createdAt).getTime();
    events.push({
      key: `traffic:${host.id}:${cycle}:${threshold}`, subject: `【Forwardmax】服务器剩余流量不足 — ${name}`,
      text: `主机：${name}\n套餐：${amount(limit)}\n已用：${amount(used)}\n剩余：${amount(left)}（${(left / limit * 100).toFixed(1)}%）\n计费统计起点：${fmt.format(cycle)}\n提醒阈值：${threshold}%${suffix}`,
    });
  }
  return events;
}

export async function hostEmailSettings() {
  const [config, addresses] = await Promise.all([getEmailConfig(), db.getSetting("hostOperationsEmailTo")]);
  const recipients = parseAdminCopyRecipients(addresses).valid;
  const smtpReady = !!(config.enabled && config.host && config.from);
  return { ready: smtpReady && recipients.length > 0, smtpReady, recipients };
}

export async function deliverHostEmail(key: string, mail: MailPayload, now: number, send = (payload: MailPayload) => sendMail(payload, { ipv4Only: true })) {
  const eventKey = createHash("sha256").update(`${key}:email:${mail.to.toLowerCase()}`).digest("hex");
  const table = q("host_email_deliveries");
  const [previous] = await queryRaw<{ status: string; attempts: number; updatedAt: number }>(
    `SELECT * FROM ${table} WHERE ${q("eventKey")}=?`, [eventKey]);
  const timestamp = Math.floor(now / 1000);
  let attempts = 1;
  if (previous) {
    attempts = Number(previous.attempts) + 1;
    if (previous.status !== "retry" || attempts > 3 || timestamp - Number(previous.updatedAt) < 300 * (attempts - 1)) return false;
    const claim = await executeRaw(`UPDATE ${table} SET ${q("status")}=?, ${q("attempts")}=?, ${q("updatedAt")}=? WHERE ${q("eventKey")}=? AND ${q("status")}=? AND ${q("attempts")}=?`,
      ["sending", attempts, timestamp, eventKey, "retry", previous.attempts]);
    if (!(claim.changes ?? claim.rowCount ?? claim.affectedRows)) return false;
  } else {
    try {
      await executeRaw(`INSERT INTO ${table} (${q("eventKey")},${q("status")},${q("updatedAt")}) VALUES (?,?,?)`, [eventKey, "sending", timestamp]);
    } catch (error) {
      if ((await queryRaw(`SELECT ${q("id")} FROM ${table} WHERE ${q("eventKey")}=?`, [eventKey])).length) return false;
      throw error;
    }
  }
  let status = "sent";
  let reason: string | null = null;
  try {
    if ((await send(mail)).skipped) { status = "retry"; reason = "SMTP_DISABLED"; }
  } catch (error) {
    const cause = (error as { cause?: { code?: string; responseCode?: number } })?.cause;
    const responseCode = Number(cause?.responseCode);
    // Retry explicit SMTP temporary rejections and pre-delivery connection failures only.
    // A lost reply after DATA is ambiguous, as is a process stop after the claim.
    const temporary = (responseCode >= 400 && responseCode < 500) || ["ECONNECTION", "EDNS"].includes(cause?.code ?? "");
    status = temporary && attempts < 3 ? "retry" : "failed";
    reason = responseCode > 0 ? `SMTP_${responseCode}` : "SMTP_DELIVERY_FAILED";
  }
  await executeRaw(`UPDATE ${table} SET ${q("status")}=?, ${q("lastError")}=? WHERE ${q("eventKey")}=?`, [status, reason, eventKey]);
  if (reason) console.warn(`[HostEmail] event=${eventKey} attempt=${attempts} status=${status} reason=${reason}`);
  return true;
}

export async function runHostEmailReminders() {
  const settings = await hostEmailSettings();
  if (!settings.ready) return;
  const hosts = await queryRaw<Host>(`SELECT * FROM ${q("hosts")} WHERE ${q("emailTrafficAlertEnabled")}=${boolLiteral(true)} OR ${q("emailRenewalReminderEnabled")}=${boolLiteral(true)} ORDER BY ${q("id")}`);
  const trafficIds = hosts.filter(host => host.emailTrafficAlertEnabled && Number(host.trafficLimit) > 0).map(host => Number(host.id));
  const traffic = new Map((trafficIds.length ? await db.getHostTrafficSummary(trafficIds) : []).map((row: any) => [Number(row.hostId), row]));
  const panelUrl = String(await db.getSetting("panelPublicUrl") || "").replace(/\/+$/, "");
  const now = Date.now();
  let attempted = 0;
  for (const host of hosts) {
    // Raw portable schema date fields are epoch seconds in every supported backend.
    const dates = { stoppedAt: host.stoppedAt, lastTrafficReset: host.lastTrafficReset, createdAt: host.createdAt };
    for (const key of Object.keys(dates) as Array<keyof typeof dates>) {
      const value = dates[key];
      if (value != null && !(value instanceof Date) && Number(value) > 0) host[key] = new Date(Number(value) * 1000);
    }
    for (const { key, ...mail } of hostEmailEvents(host, traffic.get(Number(host.id)), now, panelUrl ? `${panelUrl}/hosts` : "")) {
      for (const to of settings.recipients) {
        if (await deliverHostEmail(key, { ...mail, to }, now)) attempted++;
        if (attempted >= 20) return;
      }
    }
  }
}
