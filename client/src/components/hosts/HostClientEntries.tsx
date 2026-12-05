import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { t } from "@/i18n";
import type { ClientEntryConfig } from "@shared/clientEntryAddresses";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";

export default function HostClientEntries({ value, onChange }: { value: ClientEntryConfig; onChange: (value: ClientEntryConfig) => void }) {
  function edit(index: number, patch: Partial<ClientEntryConfig["entries"][number]>) {
    const entries = value.entries.map((entry, i) => i === index ? { ...entry, ...patch } : entry);
    const available = entries.findIndex(entry => entry.enabled);
    const defaultIndex = value.defaultIndex !== null && entries[value.defaultIndex]?.enabled ? value.defaultIndex : available < 0 ? null : available;
    onChange({ ...value, entries, defaultIndex });
  }

  function move(index: number, step: number) {
    const entries = [...value.entries];
    const next = index + step;
    const originalDefault = value.defaultIndex === null ? null : entries[value.defaultIndex];
    [entries[index], entries[next]] = [entries[next], entries[index]];
    onChange({ ...value, entries, defaultIndex: originalDefault === null ? null : entries.indexOf(originalDefault) });
  }

  function remove(index: number) {
    const originalDefault = value.defaultIndex === null ? null : value.entries[value.defaultIndex];
    const entries = value.entries.filter((_, i) => i !== index);
    const next = originalDefault ? entries.indexOf(originalDefault) : -1;
    const fallback = next < 0 ? entries.findIndex(entry => entry.enabled) : next;
    onChange({ ...value, entries, defaultIndex: fallback < 0 ? null : fallback });
  }

  return <section className="space-y-2 rounded-lg border p-3">
    <label className="flex items-center justify-between gap-2 text-sm font-medium">
      {t("多入口地址模式")}
      <Switch checked={value.enabled} onCheckedChange={enabled => onChange({ ...value, enabled })} />
    </label>
    {value.enabled && <>
      <p className="text-xs text-muted-foreground">{t("用于转发规则的连接地址与复制。支持本机地址、服务商映射 IPv4，以及仅配置 A 记录的域名。此设置不改动监听、主机管理地址或系统路由。")}</p>
      {value.entries.map((entry, index) => <div key={index} className="space-y-2 rounded-md border p-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-sm">{t("入口名称")}<Input value={entry.label} maxLength={64} required onChange={event => edit(index, { label: event.target.value })} /></label>
          <label className="space-y-1 text-sm">{t("客户端 IPv4 或域名")}<Input value={entry.address} maxLength={253} required onChange={event => edit(index, { address: event.target.value })} /></label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-xs"><Switch checked={entry.enabled} onCheckedChange={enabled => edit(index, { enabled })} />{t("启用此地址")}</label>
          <div className="flex flex-wrap items-center gap-1">
            <Button type="button" size="sm" variant="outline" disabled={!entry.enabled || index === value.defaultIndex} onClick={() => onChange({ ...value, defaultIndex: index })}>
              {t(index === value.defaultIndex ? "默认入口" : "设为默认")}
            </Button>
            <Button type="button" size="icon" variant="ghost" disabled={index === 0} aria-label={t("上移入口")} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
            <Button type="button" size="icon" variant="ghost" disabled={index === value.entries.length - 1} aria-label={t("下移入口")} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
            <Button type="button" size="icon" variant="ghost" aria-label={t("删除入口")} onClick={() => remove(index)}><Trash2 className="size-4" /></Button>
          </div>
        </div>
      </div>)}
      <Button type="button" size="sm" variant="outline" disabled={value.entries.length >= 16} onClick={() => onChange({ ...value, entries: [...value.entries, { label: "", address: "", enabled: true }], defaultIndex: value.defaultIndex ?? value.entries.length })}>{t("添加入口地址")}</Button>
    </>}
  </section>;
}
