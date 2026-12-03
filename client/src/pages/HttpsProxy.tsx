import { useState } from "react";
import { Link } from "wouter";
import { Copy, Plus, ShieldCheck } from "lucide-react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
import { trpc } from "@/lib/trpc";
import { copyTextToClipboard } from "@/lib/clipboard";
import { t } from "@/i18n";
import { toast } from "@/lib/localizedToast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { httpsProxyURL, proxyErrors, v2rayNHttpProxyURL } from "@shared/httpsProxy";

type Output = inferRouterOutputs<AppRouter>["httpsProxy"];
type Proxy = Output["list"][number];
type Action = "start" | "stop" | "restart" | "delete";
const empty = { name: "", hostId: "", domain: "", port: "443", username: "", password: "" };
const phases: Record<string, string> = {
  queued: "等待 Agent", config: "正在部署配置", certificate: "正在申请证书", listening: "等待实际验证",
  running: "已运行", failed: "部署失败", stopped: "已停止",
};
const actions: Record<Action, string> = { start: "启动", stop: "停止", restart: "重启", delete: "删除" };
const errorLabel = (value: string) => t(proxyErrors[value] ?? value);
const certificateStatus = (node: Proxy) => {
  if (node.environment === "staging") return t("测试证书");
  if (node.phase === "certificate") return t("申请中");
  if (!node.certificateExpiry) return t(node.error?.startsWith("acme_") ? "证书异常" : "待部署");
  if (node.certificateExpiry * 1000 <= Date.now()) return t("已过期");
  return t(node.error?.startsWith("acme_") ? "续期需关注" : "正常");
};

export default function HttpsProxy() {
  const utils = trpc.useUtils();
  const nodes = trpc.httpsProxy.list.useQuery(undefined, { refetchInterval: 4000 });
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Proxy | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [action, setAction] = useState<{ node: Proxy; action: Action } | null>(null);
  const [form, setForm] = useState(empty);
  const [problem, setProblem] = useState("");
  const [detected, setDetected] = useState<{ key: string; value: Output["preflight"] } | null>(null);
  const [credentials, setCredentials] = useState<Output["reveal"] | null>(null);
  const hosts = trpc.httpsProxy.hosts.useQuery(undefined, { enabled: creating, refetchInterval: creating ? 10000 : false });
  const preflight = trpc.httpsProxy.preflight.useMutation();
  const create = trpc.httpsProxy.create.useMutation({ gcTime: 0 });
  const edit = trpc.httpsProxy.edit.useMutation({ gcTime: 0 });
  const lifecycle = trpc.httpsProxy.lifecycle.useMutation();
  const check = trpc.httpsProxy.check.useMutation();
  const reveal = trpc.httpsProxy.reveal.useMutation({ gcTime: 0 });
  const node = nodes.data?.find(row => row.id === detailId);
  const host = hosts.data?.find(item => item.id === Number(form.hostId));
  const candidate = { hostId: Number(form.hostId), domain: form.domain, port: Number(form.port) };
  const detectionKey = JSON.stringify(candidate);
  const tested = detected?.key === detectionKey ? detected.value : null;
  const canDetect = !!host?.ready && !!form.domain.trim() && candidate.port >= 1 && candidate.port <= 65535;
  const busy = create.isPending || edit.isPending || preflight.isPending;

  function openCreate() {
    setForm(empty);
    setProblem("");
    setDetected(null);
    setCreating(true);
  }
  function openEdit(row: Proxy) {
    setForm({ ...empty, name: row.name });
    setProblem("");
    setEditing(row);
  }
  function openDetail(row: Proxy) {
    setCredentials(null);
    reveal.reset();
    setDetailId(row.id);
  }
  async function detect() {
    setProblem("");
    try { setDetected({ key: detectionKey, value: await preflight.mutateAsync(candidate) }); }
    catch (error) { setProblem((error as Error).message); }
  }
  async function save() {
    setProblem("");
    const fields = { name: form.name, username: form.username || undefined, password: form.password || undefined };
    try {
      if (editing) {
        await edit.mutateAsync({ id: editing.id, ...fields });
      } else {
        const created = await create.mutateAsync({ ...candidate, ...fields });
        setCredentials(null);
        setDetailId(created.id);
        toast.info(t("已提交部署，等待证书与连通性验证。"));
      }
      setCreating(false);
      setEditing(null);
      setForm(empty);
      await utils.httpsProxy.list.invalidate();
    } catch (error) { setProblem((error as Error).message); }
    finally { create.reset(); edit.reset(); }
  }
  async function performAction(row: Proxy, value: Action) {
    try {
      await lifecycle.mutateAsync({ id: row.id, action: value });
      setAction(null);
      await utils.httpsProxy.list.invalidate();
    } catch (error) { toast.error((error as Error).message); }
  }
  async function verify(row: Proxy) {
    try {
      const result = await check.mutateAsync({ id: row.id });
      if (result.error) toast.error(errorLabel(result.error));
      else toast.success(t("实际 HTTPS 代理请求成功"));
      await utils.httpsProxy.list.invalidate();
    } catch (error) { toast.error((error as Error).message); }
  }
  async function copy(value: string) {
    const copied = await copyTextToClipboard(value);
    if (copied) toast.success(t("已复制"));
    else toast.error(t("复制失败，请手动复制。"));
  }
  async function copyLink(row: Proxy, format: "https" | "v2rayn") {
    try {
      // Request the current credentials through the same owner-only endpoint.
      const values = await reveal.mutateAsync({ id: row.id });
      await copy(format === "v2rayn" ? v2rayNHttpProxyURL(row, values)
        : httpsProxyURL(row.domain, row.port, values.username, values.password));
    } catch (error) { toast.error((error as Error).message); }
    finally { reveal.reset(); }
  }
  const set = (key: keyof typeof empty, value: string) => setForm({ ...form, [key]: value });
  const status = (row: Proxy) => row.desired === "deleting" ? t("等待清理")
    : !row.agentOnline ? t("Agent 离线，状态待确认")
    : row.checkError && row.phase === "listening" && row.checkError !== "staging" ? t("实际验证失败")
    : row.environment === "staging" && row.phase === "listening" ? t("测试监听")
    : t(phases[row.phase] ?? "等待 Agent");
  const steps = node ? [
    [t("主机连接、DNS 与端口检查"), t("创建前已通过")],
    [t("TLS 证书"), certificateStatus(node)],
    [t("代理配置与服务"), status(node)],
    [t("实际连通性验证"), node.egressIp ? `IPv4 ${node.egressIp}`
      : node.checkError ? errorLabel(node.checkError) : t("待验证")],
  ] : [];

  return <div className="space-y-6">
    <header className="pearl-page-header flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-xl font-bold tracking-tight sm:text-2xl">{t("HTTPS 代理")}</h1>
        <Link href="/help#https-proxy-quick-start" className="text-sm text-primary hover:underline">{t("HTTPS 代理快速使用")}</Link>
      </div>
      <Button onClick={openCreate}><Plus className="mr-1 size-4" />{t("创建代理")}</Button>
    </header>
    <Card>
      <CardContent className="p-0">
        {nodes.isError ? <p role="alert" className="p-5 text-destructive">{nodes.error.message}</p>
          : !nodes.data?.length ? <p className="p-5 text-sm text-muted-foreground">{t(nodes.isPending ? "正在加载…" : "暂无 HTTPS 代理")}</p>
          : <ul className="divide-y divide-border">
            {nodes.data.map(row => <li key={row.id} className="grid gap-3 p-4 lg:grid-cols-[minmax(0,1fr)_auto]">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-medium">{row.name}</span>
                  <Badge variant="outline">HTTPS</Badge>
                  <Badge variant={row.phase === "running" && row.agentOnline ? "secondary" : "outline"}>{status(row)}</Badge>
                  <Badge variant="outline">{certificateStatus(row)}</Badge>
                </div>
                <p className="mt-1 break-all text-sm text-muted-foreground">{row.hostName ?? t("主机未知")} · {row.domain}:{row.port}</p>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" variant="ghost" onClick={() => openDetail(row)}>{t(row.canReveal ? "查看与复制" : "查看")}</Button>
                <Button size="sm" variant="ghost" disabled={check.isPending || !["listening", "running"].includes(row.phase)} onClick={() => void verify(row)}>{t("检测")}</Button>
                <Button size="sm" variant="ghost" disabled={row.desired === "deleting"} onClick={() => openEdit(row)}>{t("编辑")}</Button>
                <Button size="sm" variant="ghost" disabled={row.desired === "deleting"} onClick={() => {
                  if (row.desired === "stopped") void performAction(row, "start");
                  else setAction({ node: row, action: "stop" });
                }}>{t(row.desired === "stopped" ? "启动" : "停止")}</Button>
                <Button size="sm" variant="ghost" disabled={row.desired !== "enabled"} onClick={() => setAction({ node: row, action: "restart" })}>{t("重启")}</Button>
                <Button size="sm" variant="ghost" className="text-destructive" disabled={row.desired === "deleting"} onClick={() => setAction({ node: row, action: "delete" })}>{t("删除")}</Button>
              </div>
            </li>)}
          </ul>}
      </CardContent>
    </Card>

    <Dialog open={creating || !!editing} onOpenChange={open => { if (!open && !busy) { setCreating(false); setEditing(null); setForm(empty); } }}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(editing ? "编辑 HTTPS 代理" : "创建 HTTPS 代理")}</DialogTitle>
          <DialogDescription>{t(editing ? "留空保留原凭据。更改凭据只会重启本代理。" : "使用已纳管 VPS、自有域名和自动 TLS 证书。")}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
          <div className="space-y-1"><Label htmlFor="https-proxy-name">{t("节点名称")}</Label>
            <Input id="https-proxy-name" required maxLength={100} value={form.name} onChange={e => set("name", e.target.value)} />
          </div>
          {creating && <>
            <div className="space-y-1"><Label htmlFor="https-proxy-host">{t("部署服务器")}</Label>
              <Select value={form.hostId} onValueChange={value => set("hostId", value)}>
                <SelectTrigger id="https-proxy-host"><SelectValue placeholder={t("选择在线主机")} /></SelectTrigger>
                <SelectContent>{hosts.data?.map(item => <SelectItem key={item.id} value={String(item.id)} disabled={!item.ready}>
                  {item.name} · {item.ipv4}{item.ready ? "" : ` · ${t("需要 Agent")} ${item.minimumAgent}`}
                </SelectItem>)}</SelectContent>
              </Select>
              {!hosts.data?.length && <p className="text-xs text-muted-foreground">{t("需要有公网 IPv4 的已授权在线主机。")}</p>}
            </div>
            <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
              <div className="space-y-1"><Label htmlFor="https-proxy-domain">{t("自定义域名")}</Label>
                <Input id="https-proxy-domain" required placeholder="sg01.proxy.example.com" value={form.domain} onChange={e => set("domain", e.target.value)} />
              </div>
              <div className="space-y-1"><Label htmlFor="https-proxy-port">{t("监听端口")}</Label>
                <Input id="https-proxy-port" required type="number" min={1} max={65535} value={form.port} onChange={e => set("port", e.target.value)} />
              </div>
            </div>
            {host && <p className="break-all text-sm text-muted-foreground">{t("在 DNS 中添加 A 记录")} <code>{form.domain || "sg01.proxy.example.com"} → {host.ipv4}</code></p>}
            <p className="flex flex-wrap gap-2 text-xs"><Badge variant="outline">HTTPS</Badge><Badge variant="outline">IPv4 Only</Badge>
              <Badge variant="outline">{t("自动申请 TLS")}</Badge></p>
          </>}
          {(!editing || editing.canReveal) && <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1"><Label htmlFor="https-proxy-user">{t("用户名")}</Label>
              <Input id="https-proxy-user" autoComplete="off" placeholder={t(editing ? "保持不变" : "留空自动生成")} value={form.username} onChange={e => set("username", e.target.value)} />
            </div>
            <div className="space-y-1"><Label htmlFor="https-proxy-password">{t("密码")}</Label>
              <Input id="https-proxy-password" type="password" autoComplete="new-password" minLength={12} placeholder={t(editing ? "保持不变" : "留空自动生成")}
                value={form.password} onChange={e => set("password", e.target.value)} />
            </div>
          </div>}
          {tested && <div role="status" className="rounded-md border border-border p-3 text-sm">
            <p>{tested.error ? errorLabel(tested.error) : `${t("主机、DNS 和端口检测通过")} · ${tested.method}`}</p>
            {!!tested.a.length && <p className="break-all">A {tested.a.join(", ")}</p>}
            {!!tested.aaaa.length && <p className="break-all">AAAA {tested.aaaa.join(", ")}</p>}
          </div>}
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          <DialogFooter>
            {creating && <Button type="button" variant="outline" disabled={!canDetect || busy} onClick={() => void detect()}>{t(preflight.isPending ? "检测中…" : "检测配置")}</Button>}
            <Button disabled={busy || !form.name.trim() || (creating && !canDetect)}>{t(busy && !preflight.isPending ? "提交中…" : editing ? "保存" : "创建代理")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <Dialog open={!!detailId} onOpenChange={open => { if (!open) { setDetailId(null); setCredentials(null); reveal.reset(); } }}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>{node?.name ?? t("HTTPS 代理")}</DialogTitle>
          <DialogDescription>{node ? `HTTPS · ${node.domain}:${node.port} · IPv4 Only` : t("正在加载…")}</DialogDescription>
        </DialogHeader>
        {node && <>
          <ol className="space-y-2 text-sm" aria-live="polite">
            {steps.map(([title, info]) => <li className="flex flex-wrap justify-between gap-1" key={title}><span>{title}</span><span className="text-muted-foreground">{info}</span></li>)}
          </ol>
          {node.certificateExpiry && <p className="text-xs text-muted-foreground">{t("证书到期")} {new Date(node.certificateExpiry * 1000).toLocaleString()}</p>}
          {node.error && <p role="status" className="text-sm text-destructive">{errorLabel(node.error)}</p>}
          {node.canReveal && <>
            <div className="flex flex-wrap gap-2">
              {([["HTTPS", "协议"], [node.domain, "域名"], [String(node.port), "监听端口"]] as const).map(([value, label]) =>
                <Button key={label} size="sm" variant="outline" onClick={() => void copy(value)}>{t("复制")} {t(label)}</Button>)}
            </div>
            {node.phase === "running" && <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={reveal.isPending} onClick={() => void copyLink(node, "https")}>{t("复制标准 HTTPS 链接")}</Button>
              <Button size="sm" disabled={reveal.isPending} onClick={() => void copyLink(node, "v2rayn")}>{t("复制 v2rayN 专用链接")}</Button>
              <p className="w-full text-xs text-muted-foreground">{t("链接包含用户名和密码，请妥善保管。")}</p>
            </div>}
            {credentials ? <div className="space-y-2">
              {([["用户名", credentials.username], ["密码", credentials.password]] as const).map(([label, value]) =>
                <div key={label} className="flex items-center gap-2 text-sm"><span className="shrink-0">{t(label)}</span><code className="min-w-0 flex-1 break-all">{value}</code>
                  <Button size="icon" variant="ghost" aria-label={t("复制") + t(label)} onClick={() => void copy(value)}><Copy className="size-4" /></Button></div>)}
              <Button size="sm" variant="outline" onClick={() => setCredentials(null)}>{t("隐藏凭据")}</Button>
            </div> : <Button variant="outline" disabled={reveal.isPending} onClick={async () => {
              try { setCredentials(await reveal.mutateAsync({ id: node.id })); }
              catch (error) { toast.error((error as Error).message); }
              finally { reveal.reset(); }
            }}><ShieldCheck className="mr-1 size-4" />{t("查看凭据")}</Button>}
          </>}
        </>}
      </DialogContent>
    </Dialog>
    <Dialog open={!!action} onOpenChange={open => { if (!open && !lifecycle.isPending) setAction(null); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{action ? t(actions[action.action]) : ""} {action?.node.name}</DialogTitle>
          <DialogDescription>{t("此操作会关闭该 HTTPS 代理的现有连接。")}</DialogDescription>
        </DialogHeader>
        <DialogFooter><Button variant="outline" onClick={() => setAction(null)}>{t("取消")}</Button>
          <Button variant="destructive" disabled={lifecycle.isPending} onClick={() => action && void performAction(action.node, action.action)}>{t("确认")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
