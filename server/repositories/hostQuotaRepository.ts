import type { z } from "zod";
import { quotaChangeSchema } from "../../shared/hostQuota";
import { monitoringCapacitySchema } from "../../shared/monitoring";
import { quoteIdentifier as q } from "../dbCompat";
import { executeRaw, queryRaw, rawAffectedRows, withDatabaseTransaction } from "../dbRuntime";
import { changeQuota, observeQuota, parseQuota, quotaView } from "../hostQuota";
import { monitoringLive } from "../monitoringLive";
import { getNotificationAdminRecipients, sendUserNotification } from "../notifications";
import { seamlessBackgroundPaused } from "../seamlessMigrationState";
import { appendPanelLog } from "../_core/panelLogger";

type HostQuotaRow = {
  hostId: number; name: string; monitoringConfig: string | null; ledger: string | null; revision: number | null;
};

function sample(row: HostQuotaRow) {
  const config = row.monitoringConfig ? monitoringCapacitySchema.parse(JSON.parse(row.monitoringConfig)) : null;
  return monitoringLive.quotaSample(Number(row.hostId), config?.interface);
}

function selectFields() {
  return `h.${q("id")} AS ${q("hostId")}, h.${q("name")}, h.${q("monitoringConfig")}, p.${q("ledger")}, p.${q("revision")}`;
}

async function load(hostId: number) {
  const [row] = await queryRaw<HostQuotaRow>(`SELECT ${selectFields()} FROM ${q("hosts")} h
    LEFT JOIN ${q("host_quota_plans")} p ON p.${q("hostId")} = h.${q("id")}
    WHERE h.${q("id")} = ?`, [hostId]);
  if (!row) throw new Error("主机不存在");
  return row;
}

export async function readHostQuota(hostId: number) {
  const row = await load(hostId);
  const live = sample(row);
  return {
    revision: Number(row.revision ?? 0), liveInterface: live?.nic ?? null,
    view: row.ledger ? quotaView(parseQuota(row.ledger), Date.now()) : null,
  };
}

export async function saveHostQuota(input: z.input<typeof quotaChangeSchema>) {
  const { hostId, config, revision, calibrateBytes } = quotaChangeSchema.parse(input);
  if (config.notify && !(await getNotificationAdminRecipients()).length) {
    throw new Error("请先配置通知渠道并绑定管理员，或关闭通知推送");
  }
  await withDatabaseTransaction(async () => {
    const row = await load(hostId);
    const changed = "流量额度已更新，请刷新后重试";
    if (Number(row.revision ?? 0) !== revision) throw new Error(changed);
    const ledger = changeQuota(row.ledger ? parseQuota(row.ledger) : null, config, sample(row), Date.now(), calibrateBytes);
    const raw = JSON.stringify(ledger);
    if (!row.ledger) {
      await executeRaw(`INSERT INTO ${q("host_quota_plans")} (${q("hostId")}, ${q("ledger")}) VALUES (?, ?)`, [hostId, raw]);
    } else {
      const update = await executeRaw(`UPDATE ${q("host_quota_plans")} SET ${q("ledger")}=?, ${q("revision")}=${q("revision")}+1
        WHERE ${q("hostId")}=? AND ${q("revision")}=? AND ${q("ledger")}=?`, [raw, hostId, revision, row.ledger]);
      if (!rawAffectedRows(update)) throw new Error(changed);
    }
  });
  return readHostQuota(hostId);
}

type Alert = { hostId: number; name: string; threshold: number; percent: number; level: number };

async function notifyQuota(alert: Alert) {
  const recipients = await getNotificationAdminRecipients();
  if (!recipients.length) appendPanelLog("warn", `[HostQuota] host=${alert.hostId} no admin recipient`);
  const severity = alert.level === 4 ? "已耗尽" : alert.level === 3 ? "严重预警" : "预警";
  const safeName = alert.name.replace(/[\r\n<>@&]/g, " ");
  for (const recipient of recipients) {
    await sendUserNotification(recipient,
      `流量额度${severity} · ${safeName} (#${alert.hostId})\n已用 ${alert.percent.toFixed(2)}%，达到 ${alert.threshold}% 提醒线。按本地网卡统计，请核对服务商账单。此提醒不改变转发状态。`)
      .catch(() => appendPanelLog("warn", `[HostQuota] notification failed host=${alert.hostId} admin=${recipient.id}`));
  }
}

/** Use the scheduler's overlap guard and only visit explicitly configured
 * hosts, in bounded pages. Never run on an Agent request or emit before CAS. */
export async function sweepHostQuotas(deliver = notifyQuota) {
  if (seamlessBackgroundPaused()) return;
  let after = 0;
  const alerts: Alert[] = [];
  for (;;) {
    const rows = await queryRaw<HostQuotaRow>(`SELECT ${selectFields()} FROM ${q("host_quota_plans")} p
      JOIN ${q("hosts")} h ON h.${q("id")} = p.${q("hostId")} WHERE p.${q("hostId")}>?
      ORDER BY p.${q("hostId")} ASC LIMIT 100`, [after]);
    for (const row of rows) {
      const hostId = Number(row.hostId);
      after = hostId;
      if (!row.ledger) continue;
      try {
        const state = parseQuota(row.ledger);
        const now = Date.now();
        observeQuota(state, sample(row), now);
        const view = quotaView(state, now);
        const alert = view.period.active && state.config.notify && view.level > state.seen && alerts.length < 20;
        if (alert) state.seen = view.level;
        const raw = JSON.stringify(state);
        if (raw === row.ledger) continue;
        const result = await executeRaw(`UPDATE ${q("host_quota_plans")} SET ${q("ledger")}=? WHERE ${q("hostId")}=? AND ${q("revision")}=? AND ${q("ledger")}=?`,
          [raw, hostId, row.revision, row.ledger]);
        if (alert && rawAffectedRows(result)) {
          alerts.push({ hostId, name: row.name, threshold: state.config.thresholds[view.level - 1], level: view.level, percent: view.percent! });
        }
      } catch {
        appendPanelLog("warn", `[HostQuota] skipped host=${hostId}, check quota and interface configuration`);
      }
    }
    if (rows.length < 100) break;
  }
  for (const alert of alerts) await deliver(alert).catch(() => appendPanelLog("warn", `[HostQuota] delivery failed host=${alert.hostId}`));
}
