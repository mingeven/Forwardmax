import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { t } from "@/i18n";
import { clientEntryAddressSchema, clientEntryChoices } from "@shared/clientEntryAddresses";

type Props = {
  host?: Parameters<typeof clientEntryChoices>[0];
  entryDomain?: string | null;
  inherited?: string | null;
  value: string;
  onChange: (value: string) => void;
};

/** Store only explicit overrides. Inherited addresses always follow the current
 * host or resource so edits to unrelated settings cannot pin a stale address. */
export function ClientEntryField({ host, entryDomain, inherited, value, onChange }: Props) {
  const id = useId();
  const choices = clientEntryChoices(host, entryDomain, inherited);
  const auto = choices[0]?.value ?? "";
  const valid = !value.trim() || clientEntryAddressSchema.safeParse(value).success;
  const selected = value ? choices.some(option => option.value === value) ? value : "custom" : "auto";
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{t("客户端入口地址")}</Label>
      <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        <Select value={selected} onValueChange={option => onChange(option === "auto" ? "" : option)}>
          <SelectTrigger className="w-full min-w-0" aria-label={t("入口地址来源")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">{t("自动跟随")}</SelectItem>
            {choices.map(item => <SelectItem key={item.value} value={item.value}>{item.clientAlias ? item.label : t(item.label)} · {item.value}</SelectItem>)}
            {selected === "custom" && <SelectItem value="custom" disabled>{t("手动指定")}</SelectItem>}
          </SelectContent>
        </Select>
        <Input id={id} aria-invalid={!valid} value={value || auto} maxLength={254}
          placeholder={t("输入域名或 IPv4")} onFocus={event => event.target.select()} onChange={event => onChange(event.target.value)} />
      </div>
      <p className={valid ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>
        {valid ? t("可直接改写，清空后恢复自动跟随。只用于展示和复制，不改主机、隧道路由或 DNS。") : t("请输入域名或 IPv4，不带协议和端口。")}
      </p>
    </div>
  );
}
