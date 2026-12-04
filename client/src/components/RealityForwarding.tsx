import { useState, type FormEvent } from "react";
import { Link } from "wouter";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { t } from "@/i18n";
import { copyTextToClipboard } from "@/lib/clipboard";
import { trpc } from "@/lib/trpc";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";

type Outputs = inferRouterOutputs<AppRouter>["reality"];
type Rule = Outputs["listRules"][number];
type Action = "enable" | "stop" | "delete" | "rotate" | "retry";

const phases: Record<string, string> = {
  queued: "等待部署", installing: "正在安装组件", applying: "正在应用配置", checking: "正在检测",
  running: "正常运行", error: "部署异常", stopped: "已停止", offline: "主机离线", deleted: "已删除",
};
const errors: Record<string, string> = {
  invalid_config: "配置无效或无法读取凭据。", state_storage: "检查节点状态目录权限及磁盘空间。",
  component_unsupported: "此系统或 CPU 架构不受支持。", component_storage: "检查节点组件目录权限及磁盘空间。",
  component_https_required: "请确认 Agent 使用 HTTPS 连接主控。", component_download: "检查 Agent 到主控的 HTTPS 连接和主控组件工件。",
  component_checksum: "工件校验失败。请核对主控镜像和工件。", component_execution: "检查节点是否能运行对应架构的 Xray。",
  listener_address: "节点没有明确的本机 IPv4 监听地址。请核对主机登记地址及网络接口。",
  cover_tls: "检查掩护站点 IPv4、SNI、TLS 1.3 及证书链。",
  listener_unavailable: "检查监听端口占用及绑定权限。", relay_unavailable: "检查节点本机 TCP 监听权限。",
  xray_config: "Xray 未通过配置校验。", xray_start: "Xray 启动失败。", probe_listener: "本机客户端检测未启动。",
  protocol_or_target: "REALITY 握手或固定目标连接未通过。请检查掩护站点和目标 TCP 端口。",
  xray_exit: "Xray 已退出。检查节点内存和系统日志。",
};

const handleError = (error: { message: string }) => toast.error(error.message);

export function RealityResourceForm({ onClose }: { onClose: () => void }) {
  const hosts = trpc.reality.hosts.useQuery();
  const utils = trpc.useUtils();
  const create = trpc.reality.createResource.useMutation({
    onError: handleError,
    onSuccess: async () => {
      await utils.reality.listResources.invalidate();
      toast.success(t("端口转发已添加，请在转发规则中配置固定目标。"));
      onClose();
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    create.mutate({
      name: String(fields.get("name")), hostId: Number(fields.get("host")), coverIP: String(fields.get("cover")),
      serverName: String(fields.get("serverName")), rateMbps: Number(fields.get("rate")),
    });
  }
  return <form onSubmit={submit} className="min-h-0 space-y-3 overflow-y-auto px-0.5">
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-2"><Label asChild><span>{t("端口转发名称")}</span></Label>
        <Input name="name" maxLength={100} required />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("所属主机")} · {t("单台主机")}</span></Label>
        <select name="host" required defaultValue="" className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
          <option value="" disabled>{t("选择所属主机")}</option>
          {hosts.data?.hosts.map(host => <option key={host.id} value={host.id} disabled={!host.available}>
            {host.name} · {host.address}{host.available ? "" : ` · ${t("未就绪")}`}
          </option>)}
        </select>
      </label>
      <label className="space-y-2"><Label asChild><span>{t("掩护站点 IPv4")}</span></Label>
        <Input name="cover" required inputMode="decimal" autoComplete="off" />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("掩护站点域名（SNI）")}</span></Label>
        <Input name="serverName" maxLength={253} required autoComplete="off" />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("每条规则限速（Mbps，0 为不限速）")}</span></Label>
        <Input name="rate" type="number" min={0} max={10000} step={0.01} defaultValue={0} required />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("流量倍率（固定 1 倍，按实测字节计量）")}</span></Label>
        <Input defaultValue="1" disabled />
      </label>
    </div>
    <p className="text-xs text-muted-foreground">{t("请使用已获授权的 TLS 1.3 站点及其 IPv4，端口固定为 443。Agent 在第一条规则部署时下载并校验 Xray。")}</p>
    {hosts.error && <p role="alert" className="text-sm text-destructive">{hosts.error.message}</p>}
    {hosts.data && !hosts.data.bundled && <p role="alert" className="text-sm text-destructive">{t("当前主控缺少 AMD64 或 ARM64 Xray 工件。")}</p>}
    {hosts.data && !hosts.data.hosts.some(host => host.available) && <p className="text-sm text-muted-foreground">
      {t("请通过 HTTPS 接入主控，并将所需节点升级至 Agent {0}。", [hosts.data.minimumAgent])}
    </p>}
    <DialogFooter>
      <Button type="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
      <Button disabled={!hosts.data?.bundled || !hosts.data.hosts.some(host => host.available) || create.isPending}>{t("创建")}</Button>
    </DialogFooter>
  </form>;
}

export function RealityResources({ search }: { search: string }) {
  const utils = trpc.useUtils();
  const resources = trpc.reality.listResources.useQuery(undefined, { refetchInterval: 10_000, retry: false });
  const rules = trpc.reality.listRules.useQuery(undefined, { refetchInterval: 3_000, retry: false });
  const remove = trpc.reality.deleteResource.useMutation({
    onError: handleError, onSuccess: () => utils.reality.listResources.invalidate(),
  });
  const visible = resources.data?.filter(resource =>
    [resource.name, resource.coverIP, resource.serverName].some(part => part.toLowerCase().includes(search.toLowerCase())));
  if (!visible?.length) return null;
  return <section className="grid gap-3 md:grid-cols-2" aria-label="VLESS + REALITY">
    {visible.map(resource => {
      const related = rules.data?.filter(rule => rule.resourceId === resource.id) ?? [];
      const running = related.filter(rule => rule.phase === "running").length;
      return <Card key={resource.id}><CardContent className="space-y-2 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-all font-medium">{resource.name}</h3>
          <Badge variant="outline">VLESS + REALITY</Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          Xray {resource.xrayVersion} · {resource.available ? t("Agent 已就绪") : t("Agent 离线或需要升级")} · {related.length ? t("{0} 条运行 / {1} 条规则", [running, related.length]) : t("等待添加规则")}
        </p>
        <p className="text-xs text-muted-foreground">{resource.serverName} · {resource.coverIP}:443 · {resource.rateMbps ? `${resource.rateMbps} Mbps` : t("不限速")}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild><Link href="/rules">{t("转发规则")}</Link></Button>
          <Button size="sm" variant="ghost" disabled={!!related.length || remove.isPending}
            onClick={() => remove.mutate({ id: resource.id })}>{t("删除")}</Button>
        </div>
      </CardContent></Card>;
    })}
  </section>;
}

function RuleForm({ initial, onClose, resourceList }: {
  initial: Rule | null; onClose: () => void; resourceList: Outputs["listResources"];
}) {
  const utils = trpc.useUtils();
  const complete = async () => {
    await utils.reality.listRules.invalidate();
    onClose();
  };
  const create = trpc.reality.createRule.useMutation({ onError: handleError, onSuccess: complete });
  const update = trpc.reality.updateRule.useMutation({ onError: handleError, onSuccess: complete });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const input = { name: String(fields.get("name")), port: Number(fields.get("port") ?? initial?.port),
      targetIP: String(fields.get("ip")), targetPort: Number(fields.get("targetPort")) };
    if (initial) update.mutate({ ...input, id: initial.id });
    else create.mutate({ ...input, resourceId: Number(fields.get("resource")) });
  }
  return <form className="space-y-3" onSubmit={submit}>
    {!initial && <label className="block space-y-2"><Label asChild><span>{t("端口转发资源")}</span></Label>
      <select name="resource" required className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
        {resourceList.map(resource => <option key={resource.id} value={resource.id}>{resource.name}</option>)}
      </select>
    </label>}
    <label className="block space-y-2"><Label asChild><span>{t("规则名称")}</span></Label>
      <Input name="name" defaultValue={initial?.name} required maxLength={100} />
    </label>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-2"><Label asChild><span>{t("入口监听端口")}</span></Label>
        <Input name="port" type="number" min={1} max={65535} defaultValue={initial?.port} required
          disabled={!!initial && !(initial.state === "stopped" && initial.phase === "stopped")} />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("目标落地 IPv4")}</span></Label>
        <Input name="ip" inputMode="decimal" defaultValue={initial?.targetIP} required />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("目标落地端口")}</span></Label>
        <Input name="targetPort" type="number" min={1} max={65535} defaultValue={initial?.targetPort} required />
      </label>
    </div>
    <DialogFooter>
      <Button type="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
      <Button disabled={create.isPending || update.isPending}>{t("保存")}</Button>
    </DialogFooter>
  </form>;
}

export function RealityRuleList({ monitoring = false, hostId }: { monitoring?: boolean; hostId?: number }) {
  const utils = trpc.useUtils();
  const rules = trpc.reality.listRules.useQuery(undefined, { refetchInterval: 3000, retry: false });
  const resources = trpc.reality.listResources.useQuery(undefined, { enabled: !monitoring, retry: false });
  const [editor, setEditor] = useState<{ rule: Rule | null } | null>(null);
  const [details, setDetails] = useState<{ name: string; connection: Outputs["connection"] } | null>(null);
  const [confirm, setConfirm] = useState<{ rule: Rule; action: Action; label: string } | null>(null);
  const change = trpc.reality.changeRule.useMutation({ onError: handleError, onSuccess: async () => {
    await utils.reality.listRules.invalidate();
    setConfirm(null);
  } });
  const connection = trpc.reality.connection.useMutation({ onError: handleError, onSuccess: (data, input) => {
    setDetails({ name: rules.data?.find(rule => rule.id === input.id)?.name ?? "", connection: data });
    connection.reset();
  } });
  const visible = (rules.data ?? []).filter(rule => !hostId || hostId === rule.hostId);
  const canCreate = !monitoring && (resources.data?.length ?? 0) > 0;
  if (!visible.length && !canCreate) return null;
  return <section className="space-y-2" aria-label="VLESS + REALITY">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">VLESS + REALITY</h2>
      {canCreate && <Button size="sm" onClick={() => setEditor({ rule: null })}>{t("添加 VLESS 规则")}</Button>}
    </div>
    {rules.error && <p className="text-sm text-destructive" role="alert">{rules.error.message}</p>}
    <div className="grid gap-3 lg:grid-cols-2">
      {visible.map(rule => <Card key={rule.id}><CardContent className="space-y-2 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-all font-medium">{rule.name}</h3>
          <Badge variant={rule.phase === "error" ? "destructive" : "outline"}>
            {t(rule.state === "delete" && rule.phase !== "offline" ? "等待节点确认删除" : phases[rule.phase] ?? "等待部署")}
          </Badge>
        </div>
        <p className="break-all text-xs text-muted-foreground">{rule.publicIp}:{rule.port} → {rule.targetIP}:{rule.targetPort} · TCP</p>
        {rule.error && <p className="text-xs text-destructive">{t(errors[rule.error] ?? "部署检测失败。")}</p>}
        {monitoring ? <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
          {([
            [t("入向"), rule.rx == null ? null : `${rule.rx.toFixed(2)} Mbps`],
            [t("出向"), rule.tx == null ? null : `${rule.tx.toFixed(2)} Mbps`],
            [t("当前连接数"), rule.connections],
            [t("今日流量"), rule.today == null ? null : `${(rule.today / 1048576).toFixed(2)} MiB`],
            [t("本月流量"), rule.month == null ? null : `${(rule.month / 1048576).toFixed(2)} MiB`],
            [t("历史峰值"), rule.peak == null ? null : `${rule.peak.toFixed(2)} Mbps`],
            [t("最后上报时间"), rule.lastReport == null ? null : new Date(rule.lastReport).toLocaleString()],
          ] as const).map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd>{value ?? t("未上报")}</dd></div>)}
        </dl> : rule.state !== "delete" && <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" disabled={rule.phase !== "running" || connection.isPending}
            onClick={() => connection.mutate({ id: rule.id })}>{t("连接信息")}</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditor({ rule })}>{t("编辑")}</Button>
          {([
            rule.state === "enabled" ? ["stop", "停止"] : ["enable", "启用"],
            ["rotate", "轮换凭据"], ["delete", "删除"],
            ...(rule.phase === "error" && rule.state === "enabled" ? [["retry", "重试"]] : []),
          ] as [Action, string][]).map(([action, label]) => <Button key={action} variant="ghost" size="sm"
            onClick={() => setConfirm({ rule, action, label })}>{t(label)}</Button>)}
        </div>}
      </CardContent></Card>)}
    </div>
    <Dialog open={!!editor} onOpenChange={open => !open && setEditor(null)}>
      {editor && <DialogContent>
        <DialogHeader><DialogTitle>{t(editor.rule ? "编辑 VLESS 规则" : "添加 VLESS 规则")}</DialogTitle>
          <DialogDescription>{t("只放行指定的公网 IPv4 和 TCP 端口。变更目标会重启这条规则并断开它的现有连接。")}</DialogDescription>
        </DialogHeader>
        <RuleForm initial={editor.rule} resourceList={resources.data ?? []} onClose={() => setEditor(null)} />
      </DialogContent>}
    </Dialog>
    <Dialog open={!!details} onOpenChange={open => !open && setDetails(null)}>
      {details && <DialogContent>
        <DialogHeader><DialogTitle>{t("连接信息")} · {details.name}</DialogTitle>
          <DialogDescription>{t("链接包含认证凭据，请只分享给获授权的用户。")}</DialogDescription>
        </DialogHeader>
        <dl className="space-y-1 break-all text-sm">
          <div><dt className="text-muted-foreground">{t("入口地址")}</dt><dd>{details.connection.address}:{details.connection.port}</dd></div>
          {(["serverName", "uuid", "publicKey", "shortID"] as const).map(key =>
            <div key={key}><dt className="text-muted-foreground">{{ serverName: "SNI", uuid: "UUID", publicKey: "Public Key", shortID: "Short ID" }[key]}</dt>
              <dd className="font-mono">{details.connection[key]}</dd></div>)}
        </dl>
        <DialogFooter><Button onClick={async () => {
          const copied = await copyTextToClipboard(details.connection.url);
          if (copied) toast.success(t("已复制"));
          else toast.error(t("复制失败"));
        }}>{t("复制 VLESS 链接")}</Button></DialogFooter>
      </DialogContent>}
    </Dialog>
    <Dialog open={!!confirm} onOpenChange={open => !open && setConfirm(null)}>
      {confirm && <DialogContent>
        <DialogHeader><DialogTitle>{t(confirm.label)} · {confirm.rule.name}</DialogTitle>
          <DialogDescription>{t("操作可能断开此规则的现有连接。轮换后，客户端需要重新导入链接。")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirm(null)}>{t("取消")}</Button>
          <Button variant={confirm.action === "delete" ? "destructive" : "default"} disabled={change.isPending}
            onClick={() => change.mutate({ id: confirm.rule.id, action: confirm.action })}>{t("确认")}</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </section>;
}
