import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { quotaConfigSchema, quotaDirections, quotaModes, quotaUnits, type QuotaConfig } from "@shared/hostQuota";
import { t } from "@/i18n";

type Props = { hostId: number };

export function HostQuota({ hostId }: Props) {
  const [open, setOpen] = useState(false);
  return <section className="rounded-md border p-3">
    <Button variant="outline" size="sm" type="button" onClick={() => setOpen(value => !value)} aria-expanded={open}>
      {t("流量额度")}
    </Button>
    {open && <QuotaEditor hostId={hostId} />}
  </section>;
}

function QuotaEditor({ hostId }: Props) {
  const query = trpc.hosts.quota.useQuery({hostId});
  const [draft, setDraft] = useState<QuotaConfig>();
  const [limit, setLimit] = useState<string>();
  const [calibration, setCalibration] = useState("");
  const [thresholdText, setThresholdText] = useState<string>();
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState<number>();
  const mutation = trpc.hosts.saveQuota.useMutation({
    onSuccess: data => {
      setStatus(t("已保存流量额度"));
      setDraft(undefined);
      setRevision(undefined);
      setLimit(undefined);
      setThresholdText(undefined);
      setCalibration("");
      const stored = data;
      query.refetch().then(() => {
        if (!stored.view) setStatus(t("请刷新后检查额度"));
      }).catch(() => {});
    },
    onError: error => setStatus(error.message),
  });
  if (query.isPending) return <p className="mt-2 text-sm">{t("正在加载")}</p>;
  if (query.error) return <p role="alert" className="mt-2 text-sm">{t("读取额度失败")}</p>;
  const view = query.data?.view;
  const config = draft ?? view?.config ?? quotaConfigSchema.parse({});
  const factor = quotaUnits[config.unit];
  const format = (bytes?: number | null) => bytes == null ? t("未知") : `${+(bytes / factor).toPrecision(4)} ${config.unit}`;
  const update = (next: Partial<QuotaConfig>) => {
    setStatus("");
    setRevision(revision ?? query.data.revision);
    setDraft({...config, ...next});
  };
  function save() {
    const value = config.mode === "unlimited" ? 0 : limit == null ? config.limitBytes : Number(limit) * factor;
    const parsed = quotaConfigSchema.safeParse({
      ...config, limitBytes: Math.round(value),
      thresholds: thresholdText ? [...thresholdText.split(/[,，]/).map(Number), 100] : config.thresholds,
    });
    if (!parsed.success) return setStatus(parsed.error.issues[0].message);
    const used = calibration.trim() === "" ? undefined : Math.round(Number(calibration) * factor);
    if (used !== undefined && (!Number.isSafeInteger(used) || used < 0)) return setStatus(t("请输入有效的已用流量"));
    mutation.mutate({hostId, revision: revision ?? query.data?.revision ?? 0, config: parsed.data, calibrateBytes: used});
  }
  const inputStyle = "w-full rounded-md border bg-background px-2 py-1";
  return <div className="mt-3 space-y-3 text-sm">
    <p className="text-muted-foreground">{t("按单张监控网卡计量，包含该网卡上的其他业务。请与供应商账单核对。新额度只展示和提醒。")}</p>
    <div className="grid grid-cols-2 gap-2">
      <span>{t("周期已用")} {format(view?.used)}</span>
      <span>{t("剩余额度")} {view?.config.mode === "unlimited" ? t("不限流量") : format(view?.left)}</span>
      <span>{t("用量")} {view?.percent == null ? t("未知") : `${view.percent.toFixed(1)}%`}</span>
      <span>{t("今日消耗")} {format(view?.todayBytes)} {view?.todayBytes != null && view.todayPartial ? t("（部分）") : ""}</span>
      <span>{t("近七天日均")} {format(view?.dailyAverage)}</span>
      <span>{t("周期结束")} {view?.period.end ?? t("无固定结束日")}</span>
      <span>{t("预计耗尽")} {view?.estimate ?? t("无法预测")}</span>
      <span>{t("计量网卡")} {view?.interfaceName ?? query.data?.liveInterface ?? t("等候 Agent 样本")}</span>
    </div>
    {view?.percent != null && <progress aria-label={t("流量用量百分比")} value={Math.min(view.percent, 100)} max={100}
      className={`w-full ${view.level >= 3 ? "accent-red-500" : view.level ? "accent-amber-500" : "accent-primary"}`} />}
    {(view?.partial || view?.stale) && <p role="status" className="text-muted-foreground">{t("样本缺失或过期，该周期用量可能不完整。")}</p>}
    <div className="grid gap-2 sm:grid-cols-2">
      <label>{t("额度模式")}<select className={inputStyle} value={config.mode} onChange={e => update({mode: e.target.value as QuotaConfig["mode"]})}>
        {Object.entries(quotaModes).map(([value,label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select></label>
      <label>{t("计费方向")}<select className={inputStyle} value={config.direction} onChange={e => update({direction: e.target.value as QuotaConfig["direction"]})}>
        {Object.entries(quotaDirections).map(([value,label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select></label>
      <label>{t("单位")}<select className={inputStyle} value={config.unit} onChange={e => { setLimit(undefined); setCalibration(""); update({unit: e.target.value as QuotaConfig["unit"]}); }}>
        {Object.keys(quotaUnits).map(value => <option key={value}>{value}</option>)}
      </select></label>
      {config.mode !== "unlimited" && <label>{t("总额度")}<Input type="number" min="0" step="any" value={limit ?? (config.limitBytes || 0) / factor}
        onChange={e => {setRevision(revision ?? query.data.revision); setLimit(e.target.value);}} /></label>}
      <label>{t("时区")}<Input value={config.timeZone} placeholder="Asia/Shanghai" onChange={e => update({timeZone:e.target.value})} /></label>
      {config.mode === "monthly" && <label>{t("每月重置日")}<Input type="number" min="1" max="31" value={config.resetDay}
        onChange={e => update({resetDay:Number(e.target.value)})}/></label>}
      {(config.mode === "custom" || config.mode === "purchase") && <label>{t(config.mode === "purchase" ? "购买日期" : "起始日期")}
        <Input type="date" value={config.start ?? ""} onChange={e => update({start:e.target.value || null})}/></label>}
      {config.mode === "custom" && <label>{t("结束日期（不计入）")}<Input type="date" value={config.end ?? ""}
        onChange={e => update({end:e.target.value || null})} /></label>}
      <label>{t("预警百分比（逗号分隔，100% 始终提醒）")}<Input value={thresholdText ?? config.thresholds.slice(0,3).join(",")}
        onChange={e => {setRevision(revision ?? query.data.revision);setThresholdText(e.target.value);}} /></label>
      <label>{t("校准已用流量")} ({config.unit})<Input type="number" min="0" step="any" placeholder={t("留空保留当前统计")}
        value={calibration} onChange={e => {setRevision(revision ?? query.data.revision);setCalibration(e.target.value);}} /></label>
    </div>
    <label className="flex items-center gap-2"><input type="checkbox" checked={config.notify} onChange={e => update({notify:e.target.checked})} />
      {t("通过已配置渠道通知管理员")}</label>
    <Button type="button" size="sm" disabled={mutation.isPending} onClick={save}>{t("保存流量额度")}</Button>
    {status && <p role="status">{status}</p>}
  </div>;
}
