import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";

export default function LegacyForwardingCleanup() {
  const status = trpc.legacyForwarding.status.useQuery(undefined, {
    refetchInterval: query => query.state.data?.rules.some(rule => rule.state === "delete") ? 3_000 : false,
    retry: false,
  });
  const confirm = useConfirmDialog();
  const onSuccess = () => status.refetch();
  const onError = (error: { message: string }) => toast.error(error.message);
  const retire = trpc.legacyForwarding.retireRule.useMutation({ onSuccess, onError });
  const archive = trpc.legacyForwarding.archiveResource.useMutation({ onSuccess, onError });
  const data = status.data;
  if (status.error) return <p role="alert" className="text-sm text-destructive">{t("旧规则迁移状态读取失败")} · {status.error.message}</p>;
  if (!data || (!data.rules.length && !data.resources.length)) return null;
  return <Card><CardContent className="space-y-2 p-4">
    <h2 className="font-medium">{t("旧版接入规则迁移")}</h2>
    <p className="text-sm text-muted-foreground">{t("先备份，再用原 Agent 撤销规则。离线节点保留待确认状态与端口占用。所有规则确认撤销后，可归档资源。")}</p>
    {data.rules.map(rule => <div key={rule.ruleKey} className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-sm">
      <span>{rule.name} · {t("主机")} #{rule.hostId} · {rule.port}{Number(rule.hopPorts) > 1 ? `–${rule.port + Number(rule.hopPorts) - 1}` : ""} {rule.protocol === "reality" ? "TCP" : "UDP"}</span>
      {rule.state === "delete" ? <span>{t("等待旧 Agent 回执")}</span> : <Button size="sm" variant="outline" disabled={retire.isPending}
        onClick={async () => {
          if (await confirm({ title: t("撤销旧规则"), description: t("确认已备份并进入维护窗口。撤销会断开这条规则的连接。"), confirmText: t("撤销") })) {
            retire.mutate({ protocol: rule.protocol, id: rule.ruleKey });
          }
        }}>{t("撤销旧规则")}</Button>}
    </div>)}
    {data.resources.map(resource => <div key={resource.protocol + resource.id} className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-sm">
      <span>{resource.name} · {t("主机")} #{resource.hostId} · {resource.serverName}</span>
      <Button size="sm" variant="outline" disabled={archive.isPending}
        onClick={async () => {
          if (await confirm({ title: t("归档旧资源"), description: t("若资源使用平台 DNS，系统会先核对并清理其自有记录。"), confirmText: t("归档") })) {
            archive.mutate({ protocol: resource.protocol, id: resource.id });
          }
        }}>{t("归档旧资源")}</Button>
    </div>)}
  </CardContent></Card>;
}
