import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { defaultMonitoringCapacity, monitoringCapacitySchema, type MonitoringCapacity } from "@shared/monitoring";

const fields = [
  ["ratedIn", "额定入向"], ["ratedOut", "额定出向"], ["availableIn", "保守入向容量"], ["availableOut", "保守出向容量"],
  ["limitIn", "入向调度上限"], ["limitOut", "出向调度上限"], ["limitTotal", "双向合计上限"], ["reserve", "突发预留"],
  ["warning", "预警阈值 (%)"], ["critical", "严重阈值 (%)"],
] as const;
const interfaces = [["interface", "主监控网卡"], ["publicInterface", "公网网卡"], ["privateInterface", "内网网卡"]] as const;
const roleLabels = { entry: "入口", exit: "出口", relay: "中转" } as const;

export default function MonitoringCapacityForm({ hostId, config = defaultMonitoringCapacity }: { hostId: number; config?: MonitoringCapacity }) {
  const [draft, setDraft] = useState(config);
  const [message, setMessage] = useState("");
  const utils = trpc.useUtils();
  const save = trpc.monitoring.capacity.useMutation({
    onSuccess: () => {
      setMessage(t("已保存容量配置"));
      void utils.monitoring.snapshot.invalidate();
      void utils.monitoring.hostCapacity.invalidate({ hostId });
    },
    onError: e => setMessage(e.message),
  });
  return <div className="space-y-4">
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      {fields.map(([key, label]) => <Label key={key} className="space-y-1.5">
        <span>{t(label)}{key !== "critical" && key !== "warning" ? " · Mbps" : ""}</span>
        <Input type="number" min={0} step="any" value={draft[key] ?? ""} onChange={event => {
          const value = event.target.value;
          setDraft(current => ({ ...current, [key]: value === "" ? null : Number(value) }));
        }} />
      </Label>)}
      {interfaces.map(([key, label]) => <Label key={key} className="space-y-1.5">
        <span>{t(label)}</span>
        <Input value={draft[key] ?? ""} maxLength={15} onChange={event => {
          const value = event.target.value;
          setDraft(current => ({ ...current, [key]: value || null }));
        }} />
      </Label>)}
      <Label className="space-y-1.5">
        <span>{t("带宽类型")}</span>
        <select className="flex h-9 w-full rounded-md border bg-background px-2 text-sm" value={draft.type}
          onChange={event => setDraft(current => ({ ...current, type: event.target.value as MonitoringCapacity["type"] }))}>
          <option value="dedicated">{t("独享")}</option><option value="shared">{t("共享")}</option>
        </select>
      </Label>
    </div>
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {Object.entries(roleLabels).map(([key, label]) => {
        const role = key as MonitoringCapacity["roles"][number];
        return <Label key={key} className="flex items-center gap-2">
          <input type="checkbox" checked={draft.roles.includes(role)} onChange={event =>
            setDraft(current => ({ ...current, roles: event.target.checked ? [...current.roles, role] : current.roles.filter(value => value !== role) }))} />
          {t(label)}
        </Label>;
      })}
      <Label className="flex items-center gap-2">
        <input type="checkbox" checked={draft.maintenance} onChange={event => setDraft(current => ({ ...current, maintenance: event.target.checked }))} />
        {t("手动维护")}
      </Label>
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <Button type="button" size="sm" disabled={save.isPending} onClick={() => {
        const parsed = monitoringCapacitySchema.safeParse(draft);
        if (!parsed.success) {
          setMessage(t("请检查数值、告警阈值与网卡名称"));
          return;
        }
        save.mutate({ hostId, config: parsed.data });
      }}>{t("保存容量配置")}</Button>
      <span role="status" className="text-xs text-muted-foreground">{message}</span>
    </div>
  </div>;
}
