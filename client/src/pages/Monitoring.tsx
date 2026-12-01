import OperationsMonitorPanel from "@/components/OperationsMonitorPanel";
import { useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { Activity, AlertTriangle, ArrowDownLeft, ArrowRightLeft, ArrowUpRight, Server } from "lucide-react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";
import { downloadTextFile } from "@/lib/fileDownload";
import { getFormatLocale, t } from "@/i18n";
import { monitoringMarks, monitoringMbps, monitoringPages, type MonitoringPage } from "@shared/monitoring";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";

type Snapshot = inferRouterOutputs<AppRouter>["monitoring"]["snapshot"];
type Host = Snapshot["overviewHosts"][number];
type Rule = Snapshot["rules"][number];
type Business = Snapshot["businesses"][number];
const statusLabels: Record<string, string> = {
  fresh: "已测量", stale: "数据过期", baseline: "等候第二个样本", missing: "数据不足",
  disabled: "已停用", offline: "离线", ambiguous: "计量归属待确认", unsupported: "暂不支持",
  normal: "正常", warning: "预警", critical: "严重", unknown: "容量未确认", maintenance: "维护中",
};
const marks = {
  live_started: "开播", live_ended: "下播", pk_started: "开始 PK", pk_ended: "结束 PK",
  cohost: "多人连麦", network_issue: "网络异常",
} as const;
const detectionLabels: Record<string, string> = {
  bandwidth_burst: "流量突增", bandwidth_recovered: "带宽恢复",
  tcp_congestion: "TCP 拥塞", tcp_recovered: "TCP 恢复",
};
const roles = { entry: "入口", exit: "出口", relay: "中转" } as const;
const control = "h-9 rounded-md border border-input bg-background px-2.5 text-sm";
const locale = () => getFormatLocale();
const fixed = (number: number) => number.toLocaleString(locale(), { maximumFractionDigits: 2 });
const mbps = (number: number | null | undefined) => number == null ? "—" : `${fixed(number)} Mbps`;
const instant = (value: string | Date | number | null | undefined) => value ? new Date(value).toLocaleTimeString(locale()) : "—";
const bytes = (value: number | null) => value === null ? "—" : value >= 10 ** 9 ? `${fixed(value / 10 ** 9)} GB` : `${fixed(value / 10 ** 6)} MB`;
const readId = (search: URLSearchParams, key: string) => {
  const value = Number(search.get(key));
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
};
const monitorLink = (page: MonitoringPage, filter?: Record<string, number>) =>
  `/monitoring/${page}${filter ? "?" + new URLSearchParams(Object.entries(filter).map(([key, value]) => [key, String(value)])) : ""}`;

function Status({ value }: { value: string }) {
  const color = value === "fresh" || value === "normal" ? "text-emerald-700 dark:text-emerald-300"
    : ["warning", "stale", "baseline", "ambiguous"].includes(value) ? "text-amber-700 dark:text-amber-300"
    : ["critical", "offline"].includes(value) ? "text-destructive" : "text-muted-foreground";
  return <Badge variant="outline" className={color}>{t(statusLabels[value] ?? value)}</Badge>;
}

function Summary({ data, page }: { data: Snapshot["totals"]; page: MonitoringPage }) {
  const stats = page === "hosts"
    ? [[Server, "在线主机", `${data.online} / ${data.hosts}`], [Activity, "高负载主机", data.overloaded],
       [ArrowRightLeft, "容量未确认", data.capacityUnknown], [AlertTriangle, "异常规则", data.problems]] as const
    : [[ArrowUpRight, "业务上传", mbps(data.upload)], [ArrowDownLeft, "业务下载", mbps(data.download)],
       [Activity, "活跃规则", data.active], [AlertTriangle, "流量突增", data.bursts]] as const;
  return <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
    {stats.map(([Icon, label, value]) => <Card key={label}>
      <CardContent className="flex flex-col gap-2 p-3.5 sm:p-5">
        <span className="flex items-center gap-2 text-xs text-muted-foreground sm:text-sm"><Icon className="h-4 w-4" />{t(label)}</span>
        <span className="font-mono text-lg font-semibold tabular-nums sm:text-xl">{value}</span>
      </CardContent>
    </Card>)}
  </div>;
}

function Trend({ points, labels = ["入向", "出向"] }: {
  points: { at: number; rx: number | null; tx: number | null }[];
  labels?: [string, string];
}) {
  if (!points.length) return <div className="grid h-36 place-content-center rounded-lg border border-dashed text-sm text-muted-foreground">{t("该时间范围暂无样本")}</div>;
  return <div className="h-44 w-full sm:h-52" role="img" aria-label={t("带宽趋势")}>
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={points} margin={{ left: 4, right: 12, top: 8 }}>
        <CartesianGrid vertical={false} stroke="var(--border)" />
        <XAxis type="number" domain={["dataMin", "dataMax"]} dataKey="at" tickFormatter={at => instant(at)} tick={{ fontSize: 11 }} minTickGap={34} />
        <YAxis width={44} tick={{ fontSize: 11 }} />
        <Tooltip labelFormatter={at => new Date(at).toLocaleString(locale())} formatter={value => mbps(Number(value))} />
        <Line isAnimationActive={false} type="linear" dataKey="rx" name={t(labels[0])} stroke="var(--chart-1)" strokeWidth={2} dot={points.length < 2} />
        <Line isAnimationActive={false} type="linear" dataKey="tx" name={t(labels[1])} stroke="var(--chart-2)" strokeWidth={2} dot={points.length < 2} />
      </LineChart>
    </ResponsiveContainer>
  </div>;
}

function HostView({ data, hostId }: { data: Snapshot; hostId?: number }) {
  const [role, setRole] = useState("");
  const [groupId, setGroupId] = useState("");
  const [sort, setSort] = useState("bandwidth");
  const [search, setSearch] = useState("");
  const group = data.groups.find(row => row.id === Number(groupId));
  const hosts = data.hosts.filter((row): row is Host => "capacity" in row);
  const rank = (host: Host) => {
    if (sort === "usage") return host.capacity.peak ?? -1;
    if (sort === "remaining") return host.capacity.combinedHeadroom
      ?? (host.capacity.rx.schedulable === null || host.capacity.tx.schedulable === null ? -1 : Math.min(host.capacity.rx.schedulable, host.capacity.tx.schedulable));
    return host.rx === null && host.tx === null ? -1 : (host.rx ?? 0) + (host.tx ?? 0);
  };
  const filtered = hosts.filter(host => (!hostId || host.id === hostId)
    && (!role || host.config.roles.includes(role as keyof typeof roles))
    && (!group || group.hostIds.includes(host.id))
    && host.name.toLowerCase().includes(search.trim().toLowerCase())).sort((a, b) => rank(b) - rank(a));
  return <>
    <div className="flex flex-wrap gap-2.5">
      <Input className="w-full sm:w-48" aria-label={t("搜索主机")} placeholder={t("搜索主机")} value={search} onChange={event => setSearch(event.target.value)} />
      <select className={control} aria-label={t("业务角色")} value={role} onChange={e => setRole(e.target.value)}>
        <option value="">{t("全部角色")}</option>{Object.entries(roles).map(([key, label]) => <option value={key} key={key}>{t(label)}</option>)}
      </select>
      <select className={control} aria-label={t("主机组")} value={groupId} onChange={e => setGroupId(e.target.value)}>
        <option value="">{t("全部主机组")}</option>{data.groups.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
      </select>
      <select className={control} aria-label={t("排序方式")} value={sort} onChange={e => setSort(e.target.value)}>
        <option value="bandwidth">{t("实时带宽")}</option><option value="usage">{t("占用率")}</option><option value="remaining">{t("可调度余量")}</option>
      </select>
      {hostId && <Button asChild variant="ghost" size="sm"><Link href={monitorLink("hosts")}>{t("全部主机")}</Link></Button>}
    </div>
    <div className={hostId ? "grid gap-3" : "grid gap-3 xl:grid-cols-2"}>
      {filtered.map(host => <Card key={host.id}>
        <CardHeader className="flex flex-row items-start justify-between gap-3 p-4">
          <div className="min-w-0">
            <CardTitle className="text-base"><Link className="break-words hover:underline" href={monitorLink("hosts", { hostId: host.id })}>{host.name}</Link></CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">{host.config.roles.map(role => t(roles[role])).join(" / ")}{host.interface ? ` · ${host.interface}` : ""} · {instant(host.at)}</p>
          </div>
          <div className="flex flex-wrap justify-end gap-1.5"><Status value={host.status} /><Status value={host.capacity.status} /></div>
        </CardHeader>
        <CardContent className="space-y-3 px-4 pb-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {(["rx", "tx"] as const).map(dir => {
              const current = host.capacity[dir];
              return <div className="rounded-lg border bg-muted/20 p-3" key={dir}>
                <div className="flex flex-wrap items-center justify-between gap-1 text-sm"><span>{t(dir === "rx" ? "入向" : "出向")}</span><strong className="font-mono">{mbps(host[dir])}</strong></div>
                <div className="mt-2 h-1.5 rounded bg-muted" aria-hidden="true">
                  {current.usedPercent !== null && <div className={`h-full rounded ${host.capacity.status === "critical" ? "bg-destructive" : host.capacity.status === "warning" ? "bg-amber-500" : "bg-primary"}`} style={{ width: `${Math.min(100, current.usedPercent)}%` }} />}
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">{t("占用率")} {current.usedPercent === null ? "—" : `${fixed(current.usedPercent)}%`} · {t("剩余带宽")} {mbps(current.remaining)}</p>
                <p className="mt-1 text-xs text-muted-foreground">{t("额定")} {mbps(dir === "rx" ? host.config.ratedIn : host.config.ratedOut)} · {t("可用容量")} {mbps(current.capacity)}</p>
              </div>;
            })}
          </div>
          <p className="text-xs text-muted-foreground">{t("调度上限")} {mbps(host.config.limitIn)} / {mbps(host.config.limitOut)} · {t("突发预留")} {mbps(host.config.reserve)} · {t("已观测活跃规则")} {host.activeRules} · {t("已绑定业务")} {host.activeBusinesses}</p>
          {hostId && <>
            <Trend points={host.points} />
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div><dt className="text-muted-foreground">{t("网卡累计丢包 / 错误")}</dt><dd>{host.drops ?? "—"} / {host.errors ?? "—"}</dd></div>
              <div><dt className="text-muted-foreground">{t("主机 TCP 活跃 / 重传 / 建立失败")}</dt><dd>{host.tcp?.current ?? "—"} / {host.tcp?.retransmits ?? "—"} / {host.tcp?.failed ?? "—"}</dd></div>
              <div><dt className="text-muted-foreground">{t("公网网卡")}</dt><dd>{host.config.publicInterface || "—"} · {mbps(host.publicNic?.rx)} / {mbps(host.publicNic?.tx)}</dd></div>
              <div><dt className="text-muted-foreground">{t("内网网卡")}</dt><dd>{host.config.privateInterface || "—"} · {mbps(host.privateNic?.rx)} / {mbps(host.privateNic?.tx)}</dd></div>
            </dl>
          </>}
          <div className="flex flex-wrap gap-2">
            <Button asChild size="sm" variant="outline"><Link href={monitorLink("rules", { hostId: host.id })}>{t("查看承载业务")}</Link></Button>
            <Button asChild size="sm" variant="ghost"><Link href={`/hosts?hostId=${host.id}`}>{t("主机配置")}</Link></Button>
          </div>
        </CardContent>
      </Card>)}
    </div>
    {!filtered.length && <Empty />}
  </>;
}

function Empty() {
  return <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{t("没有匹配的数据")}</div>;
}

function BusinessEditor({ business, rules, onClose }: { business?: Business; rules: Rule[]; onClose: () => void }) {
  const [name, setName] = useState(business?.name ?? "");
  const [code, setCode] = useState(business?.code ?? "");
  const [studio, setStudio] = useState(business?.studio ?? "");
  const [notes, setNotes] = useState(business?.notes ?? "");
  const [normal, setNormal] = useState(business?.normalMbps?.toString() ?? "");
  const [peak, setPeak] = useState(business?.peakMbps?.toString() ?? "");
  const [priority, setPriority] = useState(business?.priority ?? 0);
  const [enabled, setEnabled] = useState(business?.enabled ?? true);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(() => new Set(business ? rules.filter(row => row.business?.id === business.id).map(row => row.id) : []));
  const utils = trpc.useUtils();
  const save = trpc.monitoring.saveBusiness.useMutation({ onSuccess: () => { void utils.monitoring.snapshot.invalidate(); onClose(); } });
  const pickable = rules.filter(rule => (!rule.business || rule.business.id === business?.id)
    && rule.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[82dvh] overflow-y-auto sm:max-w-xl">
      <DialogHeader><DialogTitle>{t(business ? "编辑主播业务" : "新增主播业务")}</DialogTitle>
        <DialogDescription>{t("每条逻辑规则只绑定一个业务。未绑定规则仍可监控。")}</DialogDescription></DialogHeader>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        save.mutate({ id: business?.id, name, code, studio, notes, normalMbps: normal ? Number(normal) : null,
          peakMbps: peak ? Number(peak) : null, priority, enabled, ruleIds: [...selected] });
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Label className="space-y-1">{t("主播或业务名称")}<Input required value={name} maxLength={128} onChange={e => setName(e.target.value)} /></Label>
          <Label className="space-y-1">{t("业务编号")}<Input required value={code} maxLength={64} onChange={e => setCode(e.target.value)} /></Label>
          <Label className="space-y-1">{t("工作室")}<Input value={studio} maxLength={128} onChange={e => setStudio(e.target.value)} /></Label>
          <Label className="space-y-1">{t("备注")}<Input value={notes} maxLength={1024} onChange={e => setNotes(e.target.value)} /></Label>
          <Label className="space-y-1">{t("正常参考带宽")}<Input type="number" min="0.01" step="any" value={normal} onChange={e => setNormal(e.target.value)} /></Label>
          <Label className="space-y-1">{t("高峰参考带宽")}<Input type="number" min="0.01" step="any" value={peak} onChange={e => setPeak(e.target.value)} /></Label>
          <Label className="space-y-1">{t("优先级")}<Input type="number" min={0} max={100} value={priority} onChange={e => setPriority(Number(e.target.value))} /></Label>
          <Label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />{t("业务启用")}</Label>
        </div>
        <Input placeholder={t("搜索关联规则")} aria-label={t("搜索关联规则")} value={query} onChange={e => setQuery(e.target.value)} />
        <div className="max-h-36 space-y-2 overflow-y-auto rounded-lg border p-2.5">
          {pickable.slice(0, 150).map(rule => <Label className="flex items-center gap-2" key={rule.id}>
            <input type="checkbox" checked={selected.has(rule.id)} onChange={event => {
              setSelected(current => {
                const next = new Set(current);
                if (event.target.checked) next.add(rule.id);
                else next.delete(rule.id);
                return next;
              });
            }} />{rule.name}
          </Label>)}
          {!pickable.length && <p className="text-xs text-muted-foreground">{t("没有匹配的数据")}</p>}
        </div>
        {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
        <Button type="submit" size="sm" disabled={save.isPending || selected.size > 100}>{t("保存业务")}</Button>
      </form>
    </DialogContent>
  </Dialog>;
}

const hourOptions = [[0, "60 秒"], [1 / 6, "10 分钟"], [1, "1 小时"], [24, "24 小时"], [168, "7 天"], [720, "30 天"]] as const;
function RuleDetail({ rule, hostName, linkName }: { rule: Rule; hostName: (id: number) => string; linkName: (id: number) => string }) {
  const [hours, setHours] = useState<typeof hourOptions[number][0]>(0);
  const history = trpc.monitoring.history.useQuery({ ruleId: rule.id, hours: hours || 24 }, { staleTime: 30_000 });
  const rows = history.data?.rows;
  const bucket = history.data?.bucketMinutes;
  const points = hours === 0 ? rule.points.slice(-34) : (rows ?? []).map(row => ({
    at: row.bucket.getTime(), rx: monitoringMbps(row.bytesIn, bucket! * 60_000), tx: monitoringMbps(row.bytesOut, bucket! * 60_000),
  }));
  const values = rule.points.map(row => row.rx + row.tx).sort((a, b) => a - b);
  const percent = (p: number) => values.length ? values[Math.ceil(values.length * p) - 1] : null;
  return <Card>
    <CardHeader className="gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
      <CardTitle className="text-base">{rule.name}</CardTitle>
      <select className={control} aria-label={t("趋势范围")} value={hours} onChange={e => setHours(Number(e.target.value) as typeof hours)}>
        {hourOptions.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select>
    </CardHeader>
    <CardContent className="space-y-3 px-4 pb-4">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <span>{t("业务上传")} {mbps(rule.rx)}</span><span>{t("业务下载")} {mbps(rule.tx)}</span>
        <span>{t("今日累计")} {bytes(rule.todayBytes)}</span><span>{t("近 24 小时累计")} {bytes(history.data?.dailyBytes ?? null)}</span>
      </div>
      <p className="text-xs text-muted-foreground">{t("短窗分位与峰值")} · P50 {mbps(percent(0.5))} · P95 {mbps(percent(0.95))} · {t("峰值")} {mbps(values.at(-1))}</p>
      {hours > 0 && <p className="text-xs text-muted-foreground">{t("历史曲线使用计费采样分桶平均值")}{bucket ? ` · ${bucket} min` : ""}</p>}
      {hours > 0 && history.error && <p className="text-sm text-destructive">{history.error.message}</p>}
      <Trend points={points} labels={["业务上传", "业务下载"]} />
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">{t("实测入口")}</dt><dd>{rule.observedEntry ? <Link className="text-primary hover:underline" href={monitorLink("hosts", { hostId: rule.observedEntry })}>{hostName(rule.observedEntry)}</Link> : t("实际路径未知")}</dd></div>
        <div><dt className="text-muted-foreground">{t("实测计量节点")}</dt><dd>{rule.observedBoundaries.length
          ? rule.observedBoundaries.map(row => <Link key={`${row.hostId}:${row.instanceId}`} className="mr-2 text-primary hover:underline" href={monitorLink("hosts", { hostId: row.hostId })}>{hostName(row.hostId)} #{row.instanceId}</Link>)
          : "—"}</dd></div>
        <div><dt className="text-muted-foreground">{t("配置隧道")}</dt><dd>{rule.tunnelIds.map(id => <Link key={id} className="mr-2 text-primary hover:underline" href={monitorLink("links", { linkId: id })}>{linkName(id)}</Link>)}{!rule.tunnelIds.length && "—"}</dd></div>
        <div><dt className="text-muted-foreground">{t("配置出口")}</dt><dd>{rule.exitIds.map(id => <Link key={id} className="mr-2 text-primary hover:underline" href={monitorLink("hosts", { hostId: id })}>{hostName(id)}</Link>)}{!rule.exitIds.length && "—"}</dd></div>
        <div><dt className="text-muted-foreground">{t("实测 TCP 出口")}</dt><dd>{rule.observedExitIds.map(id => <Link key={id} className="mr-2 text-primary hover:underline" href={monitorLink("hosts", { hostId: id })}>{hostName(id)}</Link>)}{!rule.observedExitIds.length && t("实际路径未知")}</dd></div>
        <div><dt className="text-muted-foreground">{t("配置落地")}</dt><dd className="break-all">{rule.target}:{rule.targetPort}</dd></div>
        <div><dt className="text-muted-foreground">{t("实测 TCP 下一跳")}</dt><dd className="break-all">
          {rule.observedTCPPeers.length ? rule.observedTCPPeers.map(row => `${hostName(row.hostId)} → ${row.address}`).join(" · ") : t("实际路径未知")}</dd></div>
        <div><dt className="text-muted-foreground">{t("计量边界")}</dt><dd>{rule.source ?? "—"}{rule.observedInstance ? ` #${rule.observedInstance}` : ""}</dd></div>
        <div><dt className="text-muted-foreground">{t("活跃 TCP / UDP 会话")}</dt><dd>{rule.currentTCP ?? "—"} / {rule.currentUDP ?? t("未提供")}</dd></div>
        <div><dt className="text-muted-foreground">{t("运行时累计错误")}</dt><dd>{rule.errorsTotal ?? "—"}</dd></div>
        <div><dt className="text-muted-foreground">{t("转发建立失败")}</dt><dd>{rule.failures ?? "—"}</dd></div>
        <div><dt className="text-muted-foreground">{t("客户端侧 TCP RTT")}</dt><dd>{rule.clientTCP?.rttMs == null ? "—" : `${fixed(rule.clientTCP.rttMs)} ms`}</dd></div>
        <div><dt className="text-muted-foreground">{t("客户端侧 TCP 重传增量")}</dt><dd>{rule.clientTCP?.retransmits ?? "—"}</dd></div>
        <div><dt className="text-muted-foreground">{t("客户端侧 TCP 待发送")}</dt><dd>{rule.clientTCP ? `${fixed(rule.clientTCP.sendQueueBytes / 1024)} KiB` : "—"}</dd></div>
      </dl>
      {(rule.burst || rule.warning) && <p className="text-sm text-amber-700 dark:text-amber-300">
        {(rule.burst ?? rule.warning)?.onset === "new_traffic" ? t("新业务流量") : t("已有业务增长")}
        {" · "}{rule.burst ? t("流量突增") : t("带宽预警")}
      </p>}
      {(rule.congestion || rule.congestionWarning) && <p className="text-sm text-destructive">
        {rule.congestion ? t("TCP 拥塞") : t("TCP 拥塞预警")}
      </p>}
      {rule.diagnostic && <p className="text-sm text-destructive">{rule.diagnostic}</p>}
      {rule.business?.notes && <p className="whitespace-pre-wrap break-words text-sm">{t("备注")} · {rule.business.notes}</p>}
    </CardContent>
  </Card>;
}

function RuleView({ data, focus }: { data: Snapshot; focus: { ruleId?: number; businessId?: number; hostId?: number } }) {
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState("");
  const [sort, setSort] = useState("total");
  const [entry, setEntry] = useState("");
  const [exit, setExit] = useState("");
  const [observedExitsOnly, setObservedExitsOnly] = useState(false);
  const [link, setLink] = useState("");
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState<Business | "new" | null>(null);
  const [message, setMessage] = useState("");
  const broadcast = trpc.monitoring.markBusiness.useMutation({ onSuccess: () => setMessage(t("已记录业务标记")), onError: e => setMessage(e.message) });
  const hostName = (id: number) => data.hosts.find(host => host.id === id)?.name ?? `#${id}`;
  const linkName = (id: number) => data.links.find(row => row.id === id)?.name ?? `#${id}`;
  const business = data.businesses.find(row => row.id === focus.businessId);
  // Fetch unfiltered logical rule candidates only while editing a business.
  const editorRules = trpc.monitoring.snapshot.useQuery({ view: "rules" }, { enabled: editing !== null, staleTime: 10_000 });
  const rank = (row: Rule) => sort === "upload" ? row.rx ?? -1 : sort === "download" ? row.tx ?? -1
    : row.rx === null ? -1 : row.rx + (row.tx ?? 0);
  const needle = search.trim().toLowerCase();
  const anomaly = (row: Rule) => row.congestion ? 4 : row.congestionWarning ? 3 : row.diagnostic || row.status === "offline" ? 2 : row.burst || row.warning ? 1 : 0;
  const rows = data.rules.filter(row => (!entry || row.entryIds.includes(Number(entry))) &&
    (!exit || (observedExitsOnly ? row.observedExitIds : row.exitIds).includes(Number(exit)))
    && (!link || row.tunnelIds.includes(Number(link))) && (!mode || (mode === "burst" ? !!(row.burst || row.warning) : mode === "error" ? !!(row.diagnostic || row.congestion || row.congestionWarning) : (row.rx ?? 0) + (row.tx ?? 0) > 0))
    && [row.name, row.business?.name, row.business?.code, row.business?.studio, row.business?.notes].some(value => value?.toLowerCase().includes(needle)))
    .sort((a, b) => (sort === "anomaly" ? anomaly(b) - anomaly(a) : 0) || rank(b) - rank(a));
  const detail = focus.ruleId ? data.rules.find(rule => rule.id === focus.ruleId) : null;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(rows.length / 24) - 1));
  return <>
    {business && <Card><CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div><h2 className="font-semibold">{business.name} · {business.code}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{business.studio || "—"} · {t("正常参考带宽")} {mbps(business.normalMbps)} · {t("高峰参考带宽")} {mbps(business.peakMbps)}</p></div>
      <div className="flex flex-wrap gap-2">
        <select className={control} aria-label={t("人工业务标记")} value="" disabled={broadcast.isPending} onChange={event => {
          if (event.target.value) broadcast.mutate({ businessId: business.id, type: event.target.value as keyof typeof marks });
        }}>
          <option value="">{t("人工业务标记")}</option>{monitoringMarks.map(mark => <option key={mark} value={mark}>{t(marks[mark])}</option>)}
        </select>
        <Button variant="outline" size="sm" onClick={() => setEditing(business)}>{t("编辑主播业务")}</Button>
      </div>
      {message && <span role="status" className="text-xs text-muted-foreground">{message}</span>}
    </CardContent></Card>}
    {detail && <RuleDetail key={detail.id} rule={detail} hostName={hostName} linkName={linkName} />}
    <div className="flex flex-wrap gap-2.5">
      <Input className="w-full sm:w-52" placeholder={t("搜索主播或规则")} aria-label={t("搜索主播或规则")} value={search} onChange={e => { setPage(0); setSearch(e.target.value); }} />
      <select className={control} aria-label={t("业务状态")} value={mode} onChange={e => { setPage(0); setMode(e.target.value); }}>
        <option value="">{t("全部状态")}</option><option value="active">{t("仅活跃")}</option><option value="error">{t("仅异常")}</option><option value="burst">{t("仅突增")}</option>
      </select>
      <select className={control} aria-label={t("排序方式")} value={sort} onChange={e => setSort(e.target.value)}>
        <option value="total">{t("合计带宽")}</option><option value="upload">{t("业务上传")}</option><option value="download">{t("业务下载")}</option>
        <option value="anomaly">{t("异常优先")}</option>
      </select>
      {([[entry, setEntry, "入口", data.hosts], [exit, setExit, "出口", data.hosts], [link, setLink, "隧道", data.links]] as const).map(([value, setter, label, choices]) =>
        <select className={control} aria-label={t(label)} value={value} key={label} onChange={e => { setPage(0); setter(e.target.value); }}>
          <option value="">{t(label)}</option>{choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>)}
      {exit && <label className="flex items-center gap-2 px-2 text-sm"><input type="checkbox" checked={observedExitsOnly}
        onChange={event => { setObservedExitsOnly(event.target.checked); setPage(0); }} />{t("仅实测 TCP 出口")}</label>}
      <Button size="sm" className="ml-auto" onClick={() => setEditing("new")}>{t("新增主播业务")}</Button>
    </div>
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {focus.hostId && <Badge variant="outline">{hostName(focus.hostId)}</Badge>}
      {(focus.hostId || focus.businessId || focus.ruleId) && <Link className="text-primary hover:underline" href={monitorLink("rules")}>{t("查看所有规则")}</Link>}
      {!business && data.businesses.slice(0, 24).map(row => <Link href={monitorLink("rules", { businessId: row.id })} key={row.id}><Badge variant="outline">{row.name}</Badge></Link>)}
    </div>
    {rows.length ? <Card className="overflow-hidden"><div className="overflow-x-auto">
      <table className="w-full min-w-[700px] text-sm">
        <thead className="bg-muted/35 text-left text-xs text-muted-foreground">
          <tr>{["主播 / 逻辑规则", "可观测路径", "业务上传", "业务下载", "合计带宽", "TCP / UDP", "今日累计", "状态", "采样时间"].map(label => <th key={label} scope="col" className="px-3 py-2.5 font-medium">{t(label)}</th>)}</tr>
        </thead>
        <tbody>
          {rows.slice(currentPage * 24, currentPage * 24 + 24).map(rule => <tr key={rule.id} className="border-t">
            <td className="px-3 py-2.5">
              {rule.business && <Link className="block text-xs text-primary hover:underline" href={monitorLink("rules", { businessId: rule.business.id })}>{rule.business.name}</Link>}
              <Link className="font-medium hover:underline" href={monitorLink("rules", { ruleId: rule.id })}>{rule.name}</Link>
            </td>
            <td className="px-3 py-2.5">
              {rule.observedEntry ? <Link className="text-primary hover:underline" href={monitorLink("hosts", { hostId: rule.observedEntry })}>{hostName(rule.observedEntry)}</Link> : "—"}
              {rule.observedExitIds.length > 0 && <span className="ml-1 text-primary">→ {rule.observedExitIds.map(hostName).join(" / ")}</span>}
              {(rule.tunnelIds.length > 0 || rule.exitIds.length > 0) && <div className="mt-1 text-xs text-muted-foreground">
                {t("配置")} {rule.tunnelIds.map(id => <Link className="mr-1 hover:underline" key={id} href={monitorLink("links", { linkId: id })}>{linkName(id)}</Link>)}
                {rule.exitIds.map(id => <Link className="mr-1 hover:underline" key={id} href={monitorLink("hosts", { hostId: id })}>{hostName(id)}</Link>)}
              </div>}
            </td>
            <td className="whitespace-nowrap px-3 py-2.5 font-mono">{mbps(rule.rx)}</td>
            <td className="whitespace-nowrap px-3 py-2.5 font-mono">{mbps(rule.tx)}</td>
            <td className="whitespace-nowrap px-3 py-2.5 font-mono">{mbps(rule.rx === null || rule.tx === null ? null : rule.rx + rule.tx)}</td>
            <td className="whitespace-nowrap px-3 py-2.5 font-mono">{rule.currentTCP ?? "—"} / {rule.currentUDP ?? "—"}</td>
            <td className="px-3 py-2.5 font-mono">{bytes(rule.todayBytes)}</td>
            <td className="px-3 py-2.5"><Status value={rule.status} />
              {(rule.burst || rule.warning) && <Badge variant="outline" className="ml-1 text-amber-600">{rule.burst ? t("流量突增") : t("带宽预警")}</Badge>}
              {(rule.congestion || rule.congestionWarning) && <Badge variant="outline" className="ml-1 text-destructive">{rule.congestion ? t("TCP 拥塞") : t("TCP 拥塞预警")}</Badge>}
            </td>
            <td className="whitespace-nowrap px-3 py-2.5 text-xs text-muted-foreground">{instant(rule.at)}</td>
          </tr>)}
        </tbody>
      </table>
    </div>{rows.length > 24 && <div className="flex justify-end gap-2 border-t p-2">
      <Button size="sm" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t("上一页")}</Button>
      <Button size="sm" variant="outline" disabled={(currentPage + 1) * 24 >= rows.length} onClick={() => setPage(currentPage + 1)}>{t("下一页")}</Button>
    </div>}</Card> : <Empty />}
    {editing && editorRules.data && <BusinessEditor business={editing === "new" ? undefined : editing} rules={editorRules.data.rules} onClose={() => setEditing(null)} />}
    {editing && !editorRules.data && <p role="status" className="text-sm text-muted-foreground">{editorRules.error?.message ?? t("加载中")}</p>}
  </>;
}

function LinkView({ data, linkId }: { data: Snapshot; linkId?: number }) {
  const [search, setSearch] = useState("");
  const hostName = (id: number) => data.hosts.find(host => host.id === id)?.name ?? `#${id}`;
  const history = trpc.monitoring.linkHistory.useQuery({ linkId: linkId ?? 1 }, { enabled: !!linkId, staleTime: 30_000 });
  const items = data.links.filter(link => (!linkId || link.id === linkId) && link.name.toLowerCase().includes(search.trim().toLowerCase()));
  return <>
    <div className="flex gap-2"><Input className="max-w-xs" value={search} onChange={e => setSearch(e.target.value)} placeholder={t("搜索链路")} aria-label={t("搜索链路")} />
      {linkId && <Button asChild variant="outline" size="sm"><Link href={monitorLink("links")}>{t("全部链路")}</Link></Button>}</div>
    <div className="grid gap-3 xl:grid-cols-2">
      {items.map(link => <Card key={link.id}>
        <CardHeader className="flex flex-row justify-between gap-2 p-4">
          <CardTitle className="text-base"><Link className="hover:underline" href={monitorLink("links", { linkId: link.id })}>{link.name}</Link></CardTitle>
          <Status value={!link.enabled ? "disabled" : link.probe?.stale ? "stale" : link.probe?.timeout ? "超时" : link.probe ? "fresh" : "missing"} />
        </CardHeader>
        <CardContent className="space-y-2 px-4 pb-4 text-sm">
          <p className="text-xs text-muted-foreground">{link.mode} · {t("配置限额")} {mbps(link.configuredLimit)}</p>
          {([[link.entryIds, "配置入口"], [link.relayIds, "配置中转"], [link.exitIds, "配置出口"]] as const).map(([ids, label]) => <div key={label}>
            <span className="mr-2 text-muted-foreground">{t(label)}</span>
            {ids.map(id => <Link key={id} className="mr-2 text-primary hover:underline" href={monitorLink("hosts", { hostId: id })}>{hostName(id)}</Link>)}
            {!ids.length && "—"}
          </div>)}
          <p>{t("探测延迟")} {!link.probe || link.probe.stale || link.probe.latencyMs === null ? "—" : `${fixed(link.probe.latencyMs)} ms`}
            {" · "}{t("探测丢包")} {link.probe && !link.probe.stale && link.probe.sent > 0 ? `${fixed(100 * (link.probe.sent - link.probe.received) / link.probe.sent)}%` : "—"}</p>
          {linkId && history.data && <p className="text-xs text-muted-foreground">
            P95 {history.data.p95 === null ? "—" : `${fixed(history.data.p95)} ms`} · {t("探测平均波动")} {history.data.meanVariation === null ? "—" : `${fixed(history.data.meanVariation)} ms`} · {t("样本数")} {history.data.count}
          </p>}
          <Link href={monitorLink("rules", { linkId: link.id })} className="inline-block text-xs text-primary hover:underline">{t("查看承载业务")}</Link>
          <p className="text-xs text-muted-foreground">{t("采样时间")} {instant(link.probe?.at)} · {t("实际路径未知")}</p>
        </CardContent>
      </Card>)}
    </div>
    {!items.length && <Empty />}
  </>;
}

function EventView({ data }: { data: Snapshot }) {
  const [page, setPage] = useState(0);
  const events = trpc.monitoring.events.useQuery({ page }, { refetchInterval: 15_000, refetchIntervalInBackground: false });
  const exportEvents = trpc.monitoring.exportEvents.useMutation({ onSuccess(data) {
    downloadTextFile("forwardmax-monitoring-events.json", JSON.stringify(data, null, 2), "application/json");
  } });
  return <div className="grid gap-3 xl:grid-cols-2">
    <Card><CardHeader className="flex-row items-center justify-between p-4">
      <CardTitle className="text-base">{t("业务异常及人工标记")}</CardTitle>
      <Button variant="outline" size="sm" disabled={exportEvents.isPending} onClick={() => exportEvents.mutate()}>{t("导出监控事件")}</Button>
    </CardHeader>
      <CardContent className="space-y-2 px-4 pb-4">
        {data.rules.map(rule => <Link key={rule.id} href={monitorLink("rules", { ruleId: rule.id })} className="block rounded-lg border bg-muted/20 p-2.5 text-sm hover:bg-muted">
          <span className="font-medium">{rule.name}</span><span className="ml-2 text-xs text-amber-700 dark:text-amber-300">
            {rule.congestion ? t("TCP 拥塞") : rule.congestionWarning ? t("TCP 拥塞预警") : rule.burst ? t("流量突增") : rule.warning ? t("带宽预警") : rule.diagnostic}
          </span>
        </Link>)}
        {events.data?.rows.map(event => {
          const route = event.ruleId ? monitorLink("rules", { ruleId: event.ruleId }) : event.businessId ? monitorLink("rules", { businessId: event.businessId }) : monitorLink("rules");
          return <Link key={event.id} href={route} className="flex justify-between gap-2 rounded-lg border p-2.5 text-sm hover:bg-muted">
            <span>{t(detectionLabels[event.type] ?? marks[event.type as keyof typeof marks] ?? event.type)}</span>
            <time className="text-xs text-muted-foreground">{new Date(Number(event.createdAt) * 1000).toLocaleString(locale())}</time>
          </Link>;
        })}
        {events.data && !events.data.rows.length && !data.rules.length && <Empty />}
        {events.error && <p role="alert" className="text-sm text-destructive">{events.error.message}</p>}
        {exportEvents.error && <p role="alert" className="text-sm text-destructive">{exportEvents.error.message}</p>}
      </CardContent>
    </Card>
    <OperationsMonitorPanel interval={15_000} />
    <div className="flex gap-2">
      <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>{t("上一页")}</Button>
      <Button variant="outline" size="sm" disabled={!events.data?.more} onClick={() => setPage(page + 1)}>{t("下一页")}</Button>
    </div>
  </div>;
}

export function HostBandwidthDetails({ hostId }: { hostId: number }) {
  const snapshot = trpc.monitoring.snapshot.useQuery({ view: "hosts", hostId }, { staleTime: 30_000, refetchOnWindowFocus: false });
  if (snapshot.error) return <p role="alert">{snapshot.error.message}</p>;
  return snapshot.data ? <HostView data={snapshot.data} hostId={hostId} /> : <p role="status">{t("加载中")}</p>;
}

export default function Monitoring() {
  const [location] = useLocation();
  const rawSearch = useSearch();
  const view = monitoringPages.find(page => location === `/monitoring/${page.key}`)?.key ?? "hosts";
  const search = new URLSearchParams(rawSearch);
  const focus = { hostId: readId(search, "hostId"), ruleId: readId(search, "ruleId"), businessId: readId(search, "businessId"), linkId: readId(search, "linkId") };
  const snapshot = trpc.monitoring.snapshot.useQuery({ view, ...focus }, {
    refetchInterval: view === "events" || view === "links" ? 10_000 : 3_000, refetchIntervalInBackground: false,
    refetchOnWindowFocus: true, retry: false,
  });
  const current = monitoringPages.find(page => page.key === view)!;
  const data = snapshot.data;
  return <div className="space-y-4">
    <header className="pearl-page-header">
      <div><h1 className="text-xl font-semibold sm:text-2xl">{t(current.label)}</h1>
        <p className="mt-1 text-xs text-muted-foreground">{t("实时监控")}{data ? ` · ${t("已测量规则")} ${data.totals.measured} / ${data.totals.enabled}` : ""}</p></div>
      {data && <span className="text-xs text-muted-foreground">{t("面板读取时间")} {instant(data.at)}</span>}
    </header>
    <nav aria-label={t("实时监控")} className="flex flex-wrap gap-1 rounded-xl border bg-card p-1.5">
      {monitoringPages.filter(page => page.key !== "hosts").map(page => <Button key={page.key} variant={view === page.key ? "secondary" : "ghost"} size="sm" asChild>
        <Link href={monitorLink(page.key)} aria-current={view === page.key ? "page" : undefined}>{t(page.label)}</Link>
      </Button>)}
    </nav>
    {snapshot.error && <p role="alert" className="rounded-lg border border-destructive/30 p-3 text-sm text-destructive">{t("监控数据更新失败")} · {snapshot.error.message}</p>}
    {!data ? (!snapshot.error && <p className="text-sm text-muted-foreground" role="status">{t("加载中")}</p>) : <>
      {data.limited && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{t("部分节点未进入当前采样范围")}</p>}
      {(view === "hosts" || view === "rules") && <Summary data={data.totals} page={view} />}
      {view === "hosts" && <HostView data={data} hostId={focus.hostId} />}
      {view === "rules" && <RuleView data={data} focus={focus} />}
      {view === "links" && <LinkView data={data} linkId={focus.linkId} />}
      {view === "events" && <EventView data={data} />}
    </>}
  </div>;
}
