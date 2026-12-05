import { useState, type FormEvent } from "react";
import { copyTextToClipboard } from "@/lib/clipboard";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { t } from "@/i18n";
import { encryptedForwardLabels, type EncryptedForwardProtocol } from "@shared/reality";
import { trpc } from "@/lib/trpc";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";

type Outputs = inferRouterOutputs<AppRouter>["reality"];
type Rule = Outputs["listRules"][number];
export type EncryptedResource = Outputs["listResources"][number];
type Action = "enable" | "stop" | "delete" | "rotate" | "retry";

const phases: Record<string, string> = {
  queued: "等待部署", installing: "正在安装组件", applying: "正在应用配置", checking: "正在检测",
  certificate: "正在申请或核验证书",
  running: "本机协议正常", error: "部署异常", stopped: "已停止", offline: "主机离线", deleted: "已删除",
};
const errors: Record<string, string> = {
  invalid_config: "配置无效或无法读取凭据。", state_storage: "检查节点状态目录权限及磁盘空间。",
  component_unsupported: "此系统或 CPU 架构不受支持。", component_storage: "检查节点组件目录权限及磁盘空间。",
  component_https_required: "请确认 Agent 使用 HTTPS 连接主控。", component_download: "检查 Agent 到主控的 HTTPS 连接和主控组件工件。",
  component_checksum: "工件校验失败。请核对主控镜像和工件。", component_execution: "检查节点是否能运行对应架构的转发组件。",
  listener_address: "节点没有明确的本机 IPv4 监听地址。请核对主机登记地址及网络接口。",
  cover_tls: "检查掩护站点 IPv4、SNI、TLS 1.3 及证书链。",
  listener_unavailable: "检查监听端口占用及绑定权限。", relay_unavailable: "检查节点本机 TCP 监听权限。",
  xray_config: "Xray 未通过配置校验。", xray_start: "Xray 启动失败。", probe_listener: "本机客户端检测未启动。",
  protocol_or_target: "协议认证或固定目标连接未通过。请检查入口 TLS 和目标 TCP 端口。",
  certificate_failed: "检查域名 IPv4 解析、证书验证端口及节点到 CA 的 HTTPS 连通性。",
  hysteria_start: "Hysteria2 启动失败。", hysteria_exit: "Hysteria2 进程已退出。",
  xray_exit: "Xray 已退出。检查节点内存和系统日志。",
};

const handleError = (error: { message: string }) => toast.error(error.message);

function RealitySiteLibrary({ close }: { close: () => void }) {
  const sites = trpc.reality.sites.useQuery(undefined, { retry: false });
  const utils = trpc.useUtils();
  const save = trpc.reality.saveSite.useMutation({ onError: handleError, onSuccess: () => utils.reality.sites.invalidate() });
  return <Dialog open onOpenChange={open => !open && close()}><DialogContent>
    <DialogHeader><DialogTitle>{t("REALITY 站点库")}</DialogTitle>
      <DialogDescription>{t("内置候选用于自动选择。添加的站点可在高级配置中手动选择。")}</DialogDescription></DialogHeader>
    {sites.error && <p role="alert" className="text-sm text-destructive">{sites.error.message}</p>}
    <ul className="max-h-52 space-y-1 overflow-y-auto text-sm">
      {sites.data?.map(site => <li key={site.serverName} className="flex flex-wrap items-center justify-between gap-2">
        <span className="break-all">{site.serverName}{site.preset && <Badge className="ml-2" variant="outline">{t("内置候选")}</Badge>}</span>
        {!site.preset && <Button size="sm" variant="outline" disabled={save.isPending} onClick={() =>
          save.mutate({ serverName: site.serverName, enabled: !site.enabled })}>
          {t(site.enabled ? "停用" : "启用")}
        </Button>}
      </li>)}
    </ul>
    <form className="space-y-2" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      save.mutate({ serverName: String(data.get("site")), enabled: true });
      event.currentTarget.reset();
    }}>
      <label className="block space-y-1"><span>{t("站点域名")}</span><Input name="site" required maxLength={253} /></label>
      <DialogFooter><Button disabled={save.isPending}>{t("添加站点")}</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>;
}

export function RealityResourceForm({ protocol, onClose }: { protocol: EncryptedForwardProtocol; onClose: () => void }) {
  const hosts = trpc.reality.hosts.useQuery({ protocol });
  const domains = trpc.reality.platformDomains.useQuery(undefined, { enabled: protocol === "hysteria", retry: false });
  const sites = trpc.reality.sites.useQuery(undefined, { enabled: protocol === "reality", retry: false });
  const utils = trpc.useUtils();
  const [host, setHost] = useState("");
  const [zone, setZone] = useState("");
  const [domainSource, setDomainSource] = useState<string>();
  const [siteMode, setSiteMode] = useState("auto");
  const [preset, setPreset] = useState("");
  const [congestion, setCongestion] = useState("bbr");
  const [library, setLibrary] = useState(false);
  const publicDomains = domains.data ?? [];
  const source = domainSource ?? (publicDomains.length ? "platform" : "private");
  const effectiveZone = publicDomains.some(item => String(item.id) === zone) ? zone : String(publicDomains[0]?.id ?? "");
  const readyHost = hosts.data?.hosts.find(node => String(node.id) === host && !node.issue);
  const create = trpc.reality.createResource.useMutation({
    onError: handleError,
    onSuccess: async ({ dnsError }) => {
      await utils.reality.listResources.invalidate();
      if (dnsError) toast.warning(dnsError);
      else toast.success(t("端口转发已添加，请在转发规则中配置固定目标。"));
      onClose();
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (!readyHost || !hosts.data?.bundled) return;
    const serverName = String(fields.get("serverName") || "").trim();
    const coverIP = String(fields.get("coverIP") || "").trim();
    if (protocol === "reality" && siteMode === "preset" && !preset) return toast.error(t("请选择预设站点"));
    create.mutate({
      protocol, name: String(fields.get("name")), hostId: Number(readyHost.id), rateMbps: Number(fields.get("rate")),
      ...(protocol === "reality" && siteMode === "preset" && { site: { mode: "preset", serverName: preset } }),
      ...(protocol === "reality" && siteMode === "custom" && (coverIP
        ? { manual: { serverName, coverIP } }
        : { site: { mode: "custom", serverName } })),
      ...(protocol === "hysteria" && (source === "platform"
        ? { platform: { id: Number(effectiveZone) } }
        : source === "private" ? { privateCA: true as const } : { domain: String(fields.get("domain")) })),
      ...(protocol === "hysteria" && { congestion: congestion === "brutal"
        ? { mode: "brutal", sendMbps: Number(fields.get("sendMbps")), receiveMbps: Number(fields.get("receiveMbps")) }
        : { mode: "bbr" } }),
    });
  }
  return <>
    <form onSubmit={submit} className="min-h-0 space-y-3 overflow-y-auto px-0.5">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-2"><span className="text-sm font-medium">{t("端口转发名称")}</span>
          <Input name="name" maxLength={100} required />
        </label>
        <div className="min-w-0 space-y-2"><Label htmlFor="encrypted-host">{t("所属主机")} · {t("单台主机")}</Label>
          <Select value={host} onValueChange={setHost} disabled={!hosts.data?.hosts.length}>
            <SelectTrigger id="encrypted-host"><SelectValue placeholder={t("选择所属主机")} /></SelectTrigger>
            <SelectContent className="max-w-[calc(100vw-2rem)]">{hosts.data?.hosts.map(node =>
              <SelectItem key={node.id} value={String(node.id)} disabled={Boolean(node.issue)}>
                {node.name}{node.address ? ` · ${node.address}` : ""}{node.issue ? ` · ${t(node.issue)}` : ""}
              </SelectItem>)}</SelectContent>
          </Select>
        </div>
        <label className="space-y-2"><span className="text-sm font-medium">{t("每条规则限速（Mbps，0 为不限速）")}</span>
          <Input name="rate" type="number" min={0} max={10000} step={0.01} defaultValue={0} required />
        </label>
        <label className="space-y-2"><span className="text-sm font-medium">{t("流量倍率（固定 1 倍）")}</span><Input defaultValue="1" disabled /></label>
      </div>
      {protocol === "reality" ? <>
        <p className="text-sm">{t("默认在四个内置站点中自动选择，通过入口检测后保存 Target IPv4 和 SNI。")}</p>
        <details className="rounded-md border p-2">
          <summary className="cursor-pointer text-sm">{t("高级手动配置")}</summary>
          <div className="mt-2 space-y-2">
            <Label htmlFor="reality-site-mode">{t("站点来源")}</Label>
            <Select value={siteMode} onValueChange={setSiteMode}>
              <SelectTrigger id="reality-site-mode"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("自动选择")}</SelectItem>
                <SelectItem value="preset" disabled={!sites.data?.length}>{t("手动选择候选站点")}</SelectItem>
                <SelectItem value="custom">{t("自定义站点")}</SelectItem>
              </SelectContent>
            </Select>
            {siteMode === "preset" && <>
              <Label htmlFor="reality-preset">{t("预设站点")}</Label>
              <Select value={preset} onValueChange={setPreset}>
                <SelectTrigger id="reality-preset"><SelectValue placeholder={t("请选择预设站点")} /></SelectTrigger>
                <SelectContent>{sites.data?.map(site => <SelectItem key={site.serverName} value={site.serverName} disabled={!site.enabled}>
                  {site.serverName}
                </SelectItem>)}</SelectContent>
              </Select>
            </>}
            {siteMode === "custom" && <>
              <label className="block space-y-1">{t("站点域名")}<Input name="serverName" maxLength={253} /></label>
              <label className="block space-y-1">{t("Target IPv4（可选，留空自动解析）")}<Input name="coverIP" inputMode="decimal" /></label>
            </>}
            <Button type="button" size="sm" variant="outline" onClick={() => setLibrary(true)}>{t("管理站点库")}</Button>
          </div>
        </details>
      </> : <>
        <div className="space-y-1"><Label htmlFor="hysteria-domain-source">{t("证书配置")}</Label>
          <Select value={domains.isLoading ? "" : source} onValueChange={setDomainSource} disabled={domains.isLoading}>
            <SelectTrigger id="hysteria-domain-source"><SelectValue placeholder={t("正在读取平台公共域名")} /></SelectTrigger>
            <SelectContent>
              <SelectItem value="platform" disabled={!publicDomains.length}>{t("平台公共域名")}</SelectItem>
              <SelectItem value="private">{t("免域名 · 独立 CA")}</SelectItem>
              <SelectItem value="custom">{t("自定义域名")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {source === "platform" ? <div className="space-y-1">
          <Label htmlFor="hysteria-zone">{t("平台公共域名")}</Label>
          <Select value={effectiveZone} onValueChange={setZone}>
            <SelectTrigger id="hysteria-zone"><SelectValue /></SelectTrigger>
            <SelectContent>{publicDomains.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.domain}</SelectItem>)}</SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{t("保存时自动分配可用的子域名并创建 DNS 记录。")}</p>
        </div> : !domains.isLoading && source === "custom" && <label className="block space-y-1 text-sm">{t("域名")}
          <Input name="domain" maxLength={253} required />
        </label>}
        {domains.error && <p role="alert" className="text-sm text-destructive">{domains.error.message}</p>}
        <p className="text-xs text-muted-foreground">{source === "private"
          ? t("首次启用规则会为此资源生成独立 CA。客户端须先导入规则详情中的 CA，再使用 IPv4 连接。")
          : t("域名的 A 记录需指向所属主机 IPv4。首次启用规则会使用空闲 TCP 80 或 443 签发证书。")}</p>
        <p className="text-xs text-muted-foreground">{t("组件按需部署。支持跳跃的客户端可在添加规则时选择独立 UDP 范围。")}</p>
        <details className="rounded-md border p-2">
          <summary className="cursor-pointer text-sm">{t("高级拥塞控制")}</summary>
          <div className="mt-2 space-y-2">
            <Label htmlFor="hysteria-congestion">{t("拥塞控制")}</Label>
            <Select value={congestion} onValueChange={setCongestion}>
              <SelectTrigger id="hysteria-congestion"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="bbr">{t("BBR 自适应（推荐）")}</SelectItem>
                <SelectItem value="brutal">{t("Brutal 自定义速率")}</SelectItem></SelectContent>
            </Select>
            {congestion === "brutal" && <div className="grid gap-2 sm:grid-cols-2">
              <label className="space-y-1">{t("服务端发送上限（Mbps）")}<Input name="sendMbps" type="number" min={1} max={1000} required /></label>
              <label className="space-y-1">{t("服务端接收上限（Mbps）")}<Input name="receiveMbps" type="number" min={1} max={1000} required /></label>
              <p className="text-xs text-muted-foreground sm:col-span-2">{t("客户端需设置对应的目标带宽。面板规则限速单独生效。")}</p>
            </div>}
          </div>
        </details>
      </>}
      {hosts.error && <p role="alert" className="text-sm text-destructive">{hosts.error.message}</p>}
      {hosts.data && !hosts.data.bundled && <p role="alert" className="text-sm text-destructive">{t("当前主控缺少对应组件的双架构工件。")}</p>}
      {hosts.data?.hosts.length === 0 && <p className="text-sm text-muted-foreground">{t("请先在主机管理接入单台主机。")}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
        <Button disabled={!hosts.data?.bundled || !readyHost || create.isPending || (protocol === "hysteria" && domains.isLoading)}>{t("创建")}</Button>
      </DialogFooter>
    </form>
    {library && <RealitySiteLibrary close={() => setLibrary(false)} />}
  </>;
}

export function RealityResources({ resources }: { resources: EncryptedResource[] }) {
  const utils = trpc.useUtils();
  const [opened, setOpened] = useState<string | null>(null);
  const [editor, setEditor] = useState<EncryptedResource | null>(null);
  const [confirm, setConfirm] = useState<{ resource: EncryptedResource; action: "disable" | "delete" } | null>(null);
  const rules = trpc.reality.listRules.useQuery(undefined, { refetchInterval: 3_000, retry: false, enabled: resources.length > 0 });
  const refresh = () => utils.reality.listResources.invalidate();
  const remove = trpc.reality.deleteResource.useMutation({
    onError: handleError, onSuccess: async () => { setConfirm(null); await refresh(); },
  });
  const update = trpc.reality.updateResource.useMutation({
    onError: handleError, onSuccess: async () => { setEditor(null); setConfirm(null); await refresh(); },
  });
  const dns = trpc.reality.retryDNS.useMutation({ onError: handleError, onSuccess: refresh });
  if (!resources.length) return null;
  return <section className="space-y-3" aria-label={t("加密转发资源")}>
    {resources.map(resource => {
      const key = resource.protocol + resource.id;
      const related = rules.data?.filter(rule => rule.protocol === resource.protocol && rule.resourceId === resource.id) ?? [];
      const running = related.filter(rule => rule.phase === "running").length;
      const active = related.some(rule => rule.state !== "stopped" || rule.phase !== "stopped");
      return <Card key={key}><CardContent className="space-y-2 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-all font-medium">{resource.name}</h3>
          <Badge variant="outline">{encryptedForwardLabels[resource.protocol]} · {t(resource.enabled ? "已启用" : "已停用")}</Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          {resource.protocol === "reality" ? "Xray" : "Hysteria2"} {resource.componentVersion} · {resource.available ? t("Agent 已就绪") : t("Agent 离线或需要升级")} · {rules.data ? t("{0} 条运行 / {1} 条规则", [running, related.length]) : t("关联规则尚未读取")}
        </p>
        <p className="break-all text-xs text-muted-foreground">{resource.privateCA ? t("免域名 · 独立 CA") : resource.serverName} · {resource.coverIP ? `${resource.coverIP}:443 · ` : ""} {resource.rateMbps ? `${resource.rateMbps} Mbps` : t("不限速")}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" aria-expanded={opened === key} onClick={() => setOpened(opened === key ? null : key)}>{t("转发规则")}</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditor(resource)}>{t("编辑资源")}</Button>
          {resource.pendingDNS && <Button size="sm" variant="outline" disabled={dns.isPending}
            onClick={() => dns.mutate({ id: resource.id })}>{t("重试 DNS")}</Button>}
          <Button size="sm" variant="ghost" disabled={update.isPending || (resource.enabled && (!rules.data || active))}
            onClick={() => resource.enabled ? setConfirm({ resource, action: "disable" }) : update.mutate({ id: resource.id, protocol: resource.protocol, enabled: true })}>
            {t(resource.enabled ? "停用资源" : "启用资源")}
          </Button>
          <Button size="sm" variant="ghost" disabled={!rules.data || !!related.length || remove.isPending}
            onClick={() => setConfirm({ resource, action: "delete" })}>{t("删除资源")}</Button>
        </div>
        {active && <p className="text-xs text-muted-foreground">{t("停用或修改限速前，请先在此处停止关联规则并等待 Agent 确认。删除资源前需删除关联规则。")}</p>}
        {opened === key && <RealityRuleList resource={resource} />}
      </CardContent></Card>;
    })}
    <Dialog open={!!editor} onOpenChange={open => !open && setEditor(null)}>
      {editor && <DialogContent>
        <DialogHeader><DialogTitle>{t("编辑资源")}</DialogTitle>
          <DialogDescription>{t("主机、协议、站点和证书设置继续沿用。规则端口和凭据保留。")}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          update.mutate({ id: editor.id, protocol: editor.protocol, name: String(form.get("name")), rateMbps: Number(form.get("rate")) });
        }}>
          <label className="block space-y-1 text-sm">{t("资源名称")}<Input name="name" required maxLength={100} defaultValue={editor.name} /></label>
          <label className="block space-y-1 text-sm">{t("单规则限速（Mbps，0 为不限速）")}<Input name="rate" type="number" step="any" min={0} max={10000} required defaultValue={editor.rateMbps} /></label>
          <DialogFooter><Button disabled={update.isPending}>{t("保存")}</Button></DialogFooter>
        </form>
      </DialogContent>}
    </Dialog>
    <Dialog open={!!confirm} onOpenChange={open => !open && setConfirm(null)}>
      {confirm && <DialogContent>
        <DialogHeader><DialogTitle>{t(confirm.action === "delete" ? "删除资源" : "停用资源")} · {confirm.resource.name}</DialogTitle>
          <DialogDescription>{t("系统会再次检查关联规则。")}</DialogDescription>
        </DialogHeader>
        <DialogFooter><Button variant="outline" onClick={() => setConfirm(null)}>{t("取消")}</Button>
          <Button disabled={remove.isPending || update.isPending} onClick={() => {
            const input = { id: confirm.resource.id, protocol: confirm.resource.protocol };
            if (confirm.action === "delete") remove.mutate(input);
            else update.mutate({ ...input, enabled: false });
          }}>{t("确认")}</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </section>;
}

function ClientAddresses({ entries, port }: { entries: Rule["clientEntries"]; port: number }) {
  async function copy(text: string) {
    if (await copyTextToClipboard(text)) toast.success(t("已复制入口地址"));
    else toast.error(t("复制失败"));
  }
  if (!entries.length) return null;
  return <div className="flex flex-wrap gap-1">
    {entries.map((entry, index) => <Button type="button" key={entry.address} variant="outline" size="sm" className="h-auto max-w-full whitespace-normal break-all text-xs"
      onClick={() => void copy(`${entry.address}:${port}`)}>{entry.label}{index === 0 && ` · ${t("默认")}`} · {entry.address}:{port}</Button>)}
    {entries.length > 1 && <Button type="button" variant="ghost" size="sm" onClick={() => void copy(entries.map(entry => `${entry.address}:${port}`).join("\n"))}>{t("复制全部地址")}</Button>}
  </div>;
}

function RealityRuntime({ rule }: { rule: Rule }) {
  const evidence = rule.runtime;
  return <details className="rounded-md border p-2 text-xs">
    <summary className="cursor-pointer font-medium">{t("REALITY 链路验证")}</summary>
    <dl className="mt-2 grid gap-2 sm:grid-cols-2">
      {([
        [t("配置入口协议"), "VLESS + REALITY"],
        [t("Agent 实际入站"), evidence?.started ? "VLESS + REALITY" : null],
        [t("运行内核"), evidence?.version && evidence.started ? `${evidence.kernel} ${evidence.version}` : null],
        [t("实际监听"), evidence?.listening ? `${evidence.address}:${evidence.port} (TCP/IPv4)` : null],
        [t("配置已生成"), evidence && t(evidence.configured ? "通过" : "未通过")],
        [t("服务已启动"), evidence && t(evidence.started ? "运行中" : "未运行")],
        [t("端口已监听"), evidence && t(evidence.listening ? "已观测" : "未观测")],
        [t("最近一次启动的客户端协议握手"), evidence && t(evidence.handshake ? "本机客户端认证通过" : "未验证")],
        [t("固定目标转发"), `TCP → ${rule.targetIP}:${rule.targetPort}`],
        [t("最近一次启动的固定目标连接"), evidence && t(evidence.targetConnected ? "实际 TCP 连接通过" : "未验证")],
      ] as const).map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="break-all">{value ?? t("未上报")}</dd></div>)}
    </dl>
    <p className="mt-2 text-muted-foreground">{t("本机客户端检测验证入口认证及固定目标 TCP 连接。上游映射、公网入口和客户端业务仍需端到端测试。")}</p>
  </details>;
}

export function EncryptedRuleForm({ initial = null, onClose, resource }: {
  initial?: Rule | null; onClose: () => void; resource?: EncryptedResource;
}) {
  const utils = trpc.useUtils();
  const [hopPorts, setHopPorts] = useState(initial?.hopPorts ?? 0);
  const hysteria = (initial?.protocol ?? resource?.protocol) === "hysteria";
  const editable = !initial || (initial.state === "stopped" && initial.phase === "stopped");
  const complete = async () => {
    await utils.reality.listRules.invalidate();
    onClose();
  };
  const create = trpc.reality.createRule.useMutation({ onError: handleError, onSuccess: data => {
    toast.success(t("规则已创建，实际入口端口 {0}", [data.port]));
    return complete();
  } });
  const update = trpc.reality.updateRule.useMutation({ onError: handleError, onSuccess: complete });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const input = { name: String(fields.get("name")),
      targetIP: String(fields.get("ip")), targetPort: Number(fields.get("targetPort")), ...(hysteria && { hopPorts }) };
    const portInput = String(fields.get("port") ?? "");
    if (initial) update.mutate({ ...input, port: portInput ? Number(portInput) : initial.port, id: initial.id });
    else if (resource) create.mutate({ ...input, port: portInput ? Number(portInput) : undefined, resourceId: Number(resource.id), protocol: resource.protocol });
  }
  return <form className="space-y-3" onSubmit={submit}>
    <label className="block space-y-2"><Label asChild><span>{t("规则名称")}</span></Label>
      <Input name="name" defaultValue={initial?.name} required maxLength={100} />
    </label>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-2"><Label asChild><span>{t((initial?.protocol ?? resource?.protocol) === "hysteria" ? "入口 UDP 端口" : "入口 TCP 端口")}</span></Label>
        <Input name="port" type="number" min={1} max={65535} defaultValue={initial?.port} required={!!initial || hysteria}
          placeholder={!initial && !hysteria ? t("留空则随机分配端口") : undefined} disabled={!editable} />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("目标落地 IPv4")}</span></Label>
        <Input name="ip" inputMode="decimal" defaultValue={initial?.targetIP} required />
      </label>
      <label className="space-y-2"><Label asChild><span>{t("目标落地端口")}</span></Label>
        <Input name="targetPort" type="number" min={1} max={65535} defaultValue={initial?.targetPort} required />
      </label>
    </div>
    {hysteria && <details className="rounded-md border p-2" open={hopPorts > 0 ? true : undefined}>
      <summary className="cursor-pointer text-sm">{t("高级选项 · UDP 端口跳跃")}</summary>
      <div className="mt-2 space-y-2">
        <Label htmlFor="hysteria-rule-hops">{t("连续 UDP 端口数量")}</Label>
        <Select value={String(hopPorts)} onValueChange={value => setHopPorts(Number(value))} disabled={!editable}>
          <SelectTrigger id="hysteria-rule-hops"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="0">{t("单端口")}</SelectItem>
            {[2, 3, 4, 5, 6, 7, 8].map(count => <SelectItem key={count} value={String(count)}>
              {count === 4 ? t("4 个端口（推荐）") : t("{0} 个端口", [count])}
            </SelectItem>)}</SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{t("从填写的端口起连续分配。确认客户端支持跳跃，再在云安全组放通该规则的 UDP 范围。")}</p>
      </div>
    </details>}
    <DialogFooter>
      <Button type="button" variant="outline" onClick={onClose}>{t("取消")}</Button>
      <Button disabled={create.isPending || update.isPending}>{t("保存")}</Button>
    </DialogFooter>
  </form>;
}

export function RealityRuleList({ monitoring = false, hostId, search = "", resource }: { monitoring?: boolean; hostId?: number; search?: string; resource?: EncryptedResource }) {
  const utils = trpc.useUtils();
  const rules = trpc.reality.listRules.useQuery(undefined, { refetchInterval: 3000, retry: false });
  const [editor, setEditor] = useState<Rule | null>(null);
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
  const visible = (rules.data ?? []).filter(rule => (!hostId || hostId === rule.hostId) &&
    (!resource || (resource.id === rule.resourceId && resource.protocol === rule.protocol)) &&
    [rule.name, rule.resourceName ?? "", rule.publicIp, rule.targetIP, String(rule.port), ...rule.clientEntries.map(entry => entry.address)].some(value => value.toLowerCase().includes(search.trim().toLowerCase())));
  if (!visible.length && !resource) return null;
  return <section className="space-y-2" aria-label={t("加密转发规则")}>
    {rules.error && <p className="text-sm text-destructive" role="alert">{rules.error.message}</p>}
    {resource && !visible.length && <p className="text-sm text-muted-foreground">{t(rules.isLoading ? "正在读取关联规则" : "暂无关联转发规则")}</p>}
    <div className="grid gap-3 lg:grid-cols-2">
      {visible.map(rule => <Card key={rule.id}><CardContent className="space-y-2 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-all font-medium">{rule.name} <Badge variant="outline">{encryptedForwardLabels[rule.protocol]}</Badge></h3>
          <Badge variant={rule.phase === "error" ? "destructive" : "outline"}>
            {t(rule.state === "delete" && rule.phase !== "offline" ? "等待节点确认删除" : phases[rule.phase] ?? "等待部署")}
          </Badge>
        </div>
        <p className="break-all text-xs text-muted-foreground">{rule.clientEntries[0]?.address ?? rule.publicIp}:{rule.port} → {rule.targetIP}:{rule.targetPort} · {rule.protocol === "hysteria" ? "UDP → TCP" : "TCP"}</p>
        <p className="text-xs text-muted-foreground">{rule.resourceName} · {t("公网连通性未验证")}</p>
        {!monitoring && <ClientAddresses entries={rule.clientEntries} port={rule.port} />}
        {!monitoring && rule.protocol === "reality" && <RealityRuntime rule={rule} />}
        {rule.hopPorts > 0 && <p className="text-xs text-muted-foreground">
          {t("UDP 范围")} {rule.port}–{rule.port + rule.hopPorts - 1} · {t("节点收到 UDP 的端口")} {rule.observedUDPPorts.join(", ") || t("未上报")}
        </p>}
        {rule.certificateExpiresAt && <p className="text-xs text-muted-foreground">
          {t("证书有效期至")} {new Date(rule.certificateExpiresAt * 1000).toLocaleString()}
        </p>}
        {rule.error && <p className="text-xs text-destructive">{t(errors[rule.error] ?? "部署检测失败。")}</p>}
        <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
          {([
            [t("入向"), rule.rx == null ? null : `${rule.rx.toFixed(2)} Mbps`],
            [t("出向"), rule.tx == null ? null : `${rule.tx.toFixed(2)} Mbps`],
            [t("当前连接数"), rule.connections],
            [t("今日流量"), rule.today == null ? null : `${(rule.today / 1048576).toFixed(2)} MiB`],
            [t("本月流量"), rule.month == null ? null : `${(rule.month / 1048576).toFixed(2)} MiB`],
            [t("历史累计流量"), rule.total == null ? null : `${(rule.total / 1048576).toFixed(2)} MiB`],
            [t("历史峰值"), rule.peak == null ? null : `${rule.peak.toFixed(2)} Mbps`],
            [t("最后上报时间"), rule.lastReport == null ? null : new Date(rule.lastReport).toLocaleString()],
          ] as const).map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd>{value ?? t("未上报")}</dd></div>)}
        </dl>
        {!monitoring && rule.state !== "delete" && <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" disabled={rule.phase !== "running" || connection.isPending}
            onClick={() => connection.mutate({ id: rule.id })}>{t("连接信息")}</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditor(rule)}>{t("编辑")}</Button>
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
        <DialogHeader><DialogTitle>{t("编辑规则")}</DialogTitle>
          <DialogDescription>{t("只放行指定的公网 IPv4 和 TCP 端口。变更目标会重启这条规则并断开它的现有连接。")}</DialogDescription>
        </DialogHeader>
        <EncryptedRuleForm initial={editor} onClose={() => setEditor(null)} />
      </DialogContent>}
    </Dialog>
    <Dialog open={!!details} onOpenChange={open => !open && setDetails(null)}>
      {details && <DialogContent>
        <DialogHeader><DialogTitle>{t("连接信息")} · {details.name}</DialogTitle>
          <DialogDescription>{t("这些认证参数只供获授权的客户端使用。")}</DialogDescription>
        </DialogHeader>
        <dl className="space-y-1 break-all text-sm">
          <div><dt className="text-muted-foreground">{t("入口地址")}</dt><dd>{details.connection.address}:{details.connection.port}</dd></div>
          <ClientAddresses entries={details.connection.clientEntries} port={details.connection.port} />
          <div><dt className="text-muted-foreground">SNI</dt><dd>{details.connection.serverName}</dd></div>
          {details.connection.protocol === "hysteria" ? (
            <>
              <div><dt className="text-muted-foreground">{t("认证密码")}</dt><dd className="font-mono">{details.connection.password}</dd></div>
              {details.connection.hopPorts > 0 && <div><dt className="text-muted-foreground">{t("云安全组放行 UDP")}</dt>
                <dd>{details.connection.port}–{details.connection.port + details.connection.hopPorts - 1}</dd></div>}
              {details.connection.privateCA && <div><dt className="text-muted-foreground">{t("客户端证书信任")}</dt>
                <dd>{details.connection.trust?.ca ? <>
                  <p>{t("客户端应导入此资源的 CA 并开启 TLS 验证。服务器填写入口 IPv4，SNI 使用上方的证书名称。")}</p>
                  <Button type="button" size="sm" variant="outline" className="my-1" onClick={() => {
                    if (details.connection.protocol !== "hysteria" || !details.connection.trust?.ca) return;
                    const url = URL.createObjectURL(new Blob([details.connection.trust.ca], { type: "application/x-pem-file" }));
                    const download = document.createElement("a");
                    download.href = url;
                    download.download = "forwardmax-hysteria-ca.pem";
                    download.click();
                    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                  }}>{t("下载 CA 证书")}</Button>
                  <p className="text-xs">{t("叶证书 SHA-256")} {details.connection.trust.fingerprint}</p>
                  {!!details.connection.trust.caExpiresAt && <p className="text-xs">{t("CA 有效期至")} {new Date(details.connection.trust.caExpiresAt * 1000).toLocaleString()}</p>}
                </> : t("节点尚未上报 CA 证书。")}</dd>
              </div>}
            </>
          ) : (["uuid", "publicKey", "shortID"] as const).map(key =>
            <div key={key}><dt className="text-muted-foreground">{{ uuid: "UUID", publicKey: "Public Key", shortID: "Short ID" }[key]}</dt>
              <dd className="font-mono">{details.connection.protocol === "reality" ? details.connection[key] : ""}</dd></div>)}
        </dl>
      </DialogContent>}
    </Dialog>
    <Dialog open={!!confirm} onOpenChange={open => !open && setConfirm(null)}>
      {confirm && <DialogContent>
        <DialogHeader><DialogTitle>{t(confirm.label)} · {confirm.rule.name}</DialogTitle>
          <DialogDescription>{t("操作可能断开此规则的现有连接。轮换后，请在客户端更新认证参数。")}</DialogDescription>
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
