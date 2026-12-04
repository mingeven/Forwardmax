import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../../server/routers";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { toast } from "@/lib/localizedToast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Settings = inferRouterOutputs<AppRouter>["httpsProxy"]["publicDomains"];
type Domain = Settings["domains"][number];
const empty = { id: undefined as number | undefined, domain: "", zoneId: "", token: "", enabled: true };

export default function PublicDomains({ settings, open, onOpenChange }: {
  settings: Settings; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const [form, setForm] = useState(empty);
  const [problem, setProblem] = useState("");
  const utils = trpc.useUtils();
  const save = trpc.httpsProxy.savePublicDomain.useMutation({ gcTime: 0 });
  const test = trpc.httpsProxy.testPublicDomain.useMutation();
  const grant = trpc.httpsProxy.grantPublicDomain.useMutation();
  const select = (domain?: Domain) => {
    setProblem("");
    setForm(domain ? { ...empty, id: domain.id, domain: domain.domain, zoneId: domain.zoneId ?? "", enabled: domain.enabled } : empty);
  };
  async function submit() {
    setProblem("");
    try {
      await save.mutateAsync({ ...form, token: form.token || undefined });
      setForm(empty);
      await utils.httpsProxy.publicDomains.invalidate();
      toast.success(t("公共域名已保存"));
    } catch (error) { setProblem((error as Error).message); }
    finally { save.reset(); }
  }

  return <Dialog open={open} onOpenChange={value => { if (!value) select(); onOpenChange(value); }}>
    <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{t("平台公共域名")}</DialogTitle>
        <DialogDescription>{t("每项配置授权一个域名下的直属子域名。Cloudflare Token 只需对应 Zone 的读取及 DNS 编辑权限。")}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        {settings.domains.map(domain => <div key={domain.id} className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-sm">
          <span className="min-w-0 break-all">{domain.domain} · {t(domain.enabled ? "已启用" : "已停用")}</span>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => select(domain)}>{t("编辑")}</Button>
            <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate({ id: domain.id }, {
              onSuccess: () => toast.success(t("Cloudflare Zone 和 DNS 读取测试通过")),
              onError: error => toast.error(error.message),
            })}>{t("连接测试")}</Button>
          </div>
        </div>)}
      </div>
      <form className="space-y-3" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h3 className="text-sm font-medium">{t(form.id ? "编辑公共域名" : "添加公共域名")}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1"><Label htmlFor="platform-proxy-domain">{t("授权域名范围")}</Label>
            <Input id="platform-proxy-domain" required disabled={!!form.id} placeholder="proxy.example.com" value={form.domain} onChange={e => setForm({ ...form, domain: e.target.value })} />
          </div>
          <div className="space-y-1"><Label htmlFor="platform-proxy-zone">Cloudflare Zone ID</Label>
            <Input id="platform-proxy-zone" required disabled={!!form.id} value={form.zoneId} onChange={e => setForm({ ...form, zoneId: e.target.value })} />
          </div>
        </div>
        <div className="space-y-1"><Label htmlFor="platform-proxy-token">Cloudflare API Token</Label>
          <Input id="platform-proxy-token" required={!form.id} type="password" autoComplete="new-password" placeholder={form.id ? t("留空保留已存 Token") : undefined} value={form.token} onChange={e => setForm({ ...form, token: e.target.value })} />
        </div>
        <div className="flex items-center gap-2"><Switch id="platform-proxy-enabled" checked={form.enabled} onCheckedChange={enabled => setForm({ ...form, enabled })} />
          <Label htmlFor="platform-proxy-enabled">{t("允许创建新节点")}</Label>
        </div>
        {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        <div className="flex gap-2"><Button disabled={save.isPending}>{t("保存公共域名")}</Button>
          {form.id && <Button type="button" variant="outline" onClick={() => select()}>{t("添加其他域名")}</Button>}
        </div>
      </form>
      <section className="space-y-2 border-t pt-3">
        <h3 className="text-sm font-medium">{t("公共域名授权")}</h3>
        <p className="text-xs text-muted-foreground">{t("可授权现有管理员。撤销权限后，已运行代理继续运行。")}</p>
        {settings.administrators.length === 0 && <p className="text-sm text-muted-foreground">{t("暂无其他管理员")}</p>}
        {settings.administrators.map(admin => <div key={admin.id} className="flex items-center justify-between gap-2">
          <Label htmlFor={`domain-grant-${admin.id}`}>{admin.name || `#${admin.id}`}</Label>
          <Switch id={`domain-grant-${admin.id}`} checked={admin.allowed} disabled={grant.isPending} onCheckedChange={allowed => grant.mutate({ userId: admin.id, allowed }, {
            onSuccess: () => utils.httpsProxy.publicDomains.invalidate(), onError: error => toast.error(error.message),
          })} />
        </div>)}
      </section>
    </DialogContent>
  </Dialog>;
}
