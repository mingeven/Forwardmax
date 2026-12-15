import { useMemo, useState } from "react";
import { toast } from "sonner";
import { geoCountryCodes, hostGeoEdit } from "@shared/hostGeo";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { hostGeoLabel } from "./hostDisplay";

function decimal(micro: number | null | undefined) {
  return micro == null ? "" : String(micro / 1e6);
}

function LocationForm({ host, enabled }: { host: any; enabled: boolean }) {
  const utils = trpc.useUtils();
  const [manual, setManual] = useState(host.geoSource === "manual");
  const [country, setCountry] = useState<string>(host.geoCountryCode ?? "");
  const [region, setRegion] = useState<string>(host.geoRegion ?? "");
  const [city, setCity] = useState<string>(host.geoCity ?? "");
  const [latitude, setLatitude] = useState(decimal(host.geoLatitudeMicro));
  const [longitude, setLongitude] = useState(decimal(host.geoLongitudeMicro));
  const choices = useMemo(() => {
    const labels = new Intl.DisplayNames(["zh-CN"], { type: "region" });
    return geoCountryCodes.map(code => ({ code, label: labels.of(code) ?? code }))
      .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  }, []);
  function invalidate() {
    void utils.hosts.list.invalidate();
    void utils.hosts.listPage.invalidate();
    void utils.hosts.mapPoints.invalidate();
    void utils.hosts.options.invalidate();
    void utils.hosts.getById.invalidate({ id: host.id });
  }
  const save = trpc.hosts.setGeo.useMutation({
    onSuccess: result => {
      toast.success(t(result.mode === "manual" ? "已保存手动定位" : "已恢复自动定位"));
      invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const refresh = trpc.hosts.refreshGeo.useMutation({
    onSuccess: ({ queued }) => {
      if (!queued) return toast.info(t("请先保存为自动定位"));
      toast.success(t("已提交定位刷新"));
      invalidate();
    },
    onError: error => toast.error(error.message),
  });
  function submit() {
    if (manual && (!latitude.trim() || !longitude.trim())) return toast.error(t("请填写纬度和经度"));
    const result = hostGeoEdit.safeParse(manual
      ? { mode: "manual", country, region, city, latitude: Number(latitude), longitude: Number(longitude) }
      : { mode: "auto" });
    if (!result.success) return toast.error(t("请选择国家或地区，并检查纬度和经度范围"));
    save.mutate({ hostId: host.id, location: result.data });
  }
  return <div className="mt-3 space-y-3">
    <div className="flex items-center justify-between gap-2">
      <Label htmlFor="geo-manual">{t("手动定位")}</Label>
      <Switch id="geo-manual" checked={manual} onCheckedChange={setManual} />
    </div>
    {manual ? <div className="grid min-w-0 gap-2 sm:grid-cols-2">
      <Label className="space-y-1">{t("国家或地区")}
        <Select value={country} onValueChange={setCountry}><SelectTrigger className="h-8 w-full"><SelectValue placeholder={t("请选择")} /></SelectTrigger>
          <SelectContent>{choices.map(({ code, label }) => <SelectItem key={code} value={code}>{label} · {code}</SelectItem>)}</SelectContent>
        </Select>
      </Label>
      <Label className="space-y-1">{t("省或州")}<Input className="h-8" value={region} onChange={e => setRegion(e.target.value)} maxLength={100} /></Label>
      <Label className="space-y-1 sm:col-span-2">{t("城市")}<Input className="h-8" value={city} onChange={e => setCity(e.target.value)} maxLength={100} /></Label>
      <Label className="space-y-1">{t("纬度（-90 至 90）")}<Input type="number" className="h-8" step="any" value={latitude} onChange={e => setLatitude(e.target.value)} /></Label>
      <Label className="space-y-1">{t("经度（-180 至 180）")}<Input type="number" className="h-8" step="any" value={longitude} onChange={e => setLongitude(e.target.value)} /></Label>
    </div> : <p className="text-xs text-muted-foreground">{t(enabled ? "按主机公网 IPv4 定位。恢复自动定位后，手动位置将被清除。" : "系统设置中的 IP 地理定位已关闭。恢复自动定位后，仅使用已有缓存。")}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={save.isPending} onClick={submit}>{t("单独保存定位")}</Button>
      {!manual && enabled && <Button type="button" size="sm" variant="outline" disabled={refresh.isPending}
        onClick={() => refresh.mutate({ hostIds: [host.id] })}>{t("刷新定位")}</Button>}
    </div>
  </div>;
}

export default function HostGeoEditor({ host, enabled }: { host: any; enabled: boolean }) {
  const [open, setOpen] = useState(false);
  if (!host) return null;
  return <details className="rounded-lg border border-border/60 p-3" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-sm">{t("地理位置")} · {hostGeoLabel(host)}{host.geoProvider ? ` · ${host.geoProvider}` : ""}</summary>
    {open && <LocationForm host={host} enabled={enabled} />}
  </details>;
}
