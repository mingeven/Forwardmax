import { useState } from "react";
import { toast } from "sonner";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

function ProviderForm() {
  const utils = trpc.useUtils();
  const settings = trpc.system.geoProviders.useQuery();
  const [values, setValues] = useState<{ ipapi?: boolean; ipinfo?: boolean; cacheDays?: number }>({});
  const [keys, setKeys] = useState<{ ipapiToken?: string; ipinfoToken?: string }>({});
  const save = trpc.system.updateGeoProviders.useMutation({
    onSuccess: data => {
      utils.system.geoProviders.setData(undefined, data);
      setValues({});
      setKeys({});
      toast.success(t("已保存定位服务设置"));
    },
    onError: error => toast.error(error.message),
  });
  if (!settings.data) return <p>{settings.error?.message ?? t("正在加载系统设置")}</p>;
  const current = { ...settings.data, ...values };
  const { ipapi, ipinfo, cacheDays } = current;
  return <div className="mt-3 space-y-3 text-xs">
    {(["ipapi", "ipinfo"] as const).map(provider => {
      const field = `${provider}Token` as const;
      const configured = current[`${provider}Configured`];
      return <div key={provider} className="space-y-1">
        <div className="flex items-center justify-between"><Label htmlFor={`geo-${provider}`}>{provider === "ipapi" ? "ipapi.co" : "ipinfo.io"}</Label>
          <Switch id={`geo-${provider}`} checked={current[provider]} onCheckedChange={enabled => setValues({ ...values, [provider]: enabled })} />
        </div>
        <div className="flex items-center gap-1">
          <Input type="password" autoComplete="new-password" value={keys[field] ?? ""} aria-label={`${provider} API Key`} maxLength={256}
            placeholder={t(keys[field] === "" ? "保存后将移除密钥" : configured ? "已设置密钥，留空不变" : "可选 API 密钥")}
            onChange={e => setKeys({ ...keys, [field]: e.target.value || undefined })} />
          {configured && <Button type="button" size="sm" variant="outline" onClick={() => setKeys({ ...keys, [field]: "" })}>{t("移除密钥")}</Button>}
        </div>
      </div>;
    })}
    <p className="text-muted-foreground">{t("同时启用时，ipapi.co 查询失败才使用 ipinfo.io。请确认服务条款、所在地区和密钥套餐允许查询城市坐标。")}</p>
    <Label htmlFor="geo-cache-days">{t("缓存天数（1 至 30）")}</Label>
    <Input id="geo-cache-days" type="number" value={cacheDays || ""} min={1} max={30} onChange={e => setValues({ ...values, cacheDays: Number(e.target.value) })} />
    <Button type="button" size="sm" disabled={save.isPending} onClick={() => save.mutate({ ipapi, ipinfo, cacheDays, ...keys })}>{t("保存定位服务")}</Button>
  </div>;
}

export default function GeoProviderSettings() {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm">{t("定位服务与缓存")}</summary>
    {open && <ProviderForm />}
  </details>;
}
