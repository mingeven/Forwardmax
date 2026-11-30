import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
import { Link, useLocation } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { t, getFormatLocale } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { balancingConfig, smartBalancingPages, type BalancingConfig } from "@shared/smartBalancing";
import ExitIncidents from "./ExitIncidents";

const labels: Record<string, string> = {
  off: "关闭", sampling: "采集中", ready: "已更新", error: "处理失败",
  offline: "离线", maintenance: "维护中", "capacity-critical": "容量严重不足",
  "capacity-unknown": "容量未确认", "capacity-insufficient": "剩余容量不足",
  "path-unverified": "路径尚未核实", "probe-unavailable": "探测证据不足",
  "probe-unreachable": "探测失败", "node-unavailable": "节点不可用",
  excluded: "已人工排除", "target-not-allowed": "目标不在 IPv4 白名单",
  "udp-reachability-unknown": "UDP 可达性未确认", "availability-history": "主机在线历史",
  "protocol-incompatible": "协议不兼容", "rule-unavailable": "规则不可用",
  "rule-disabled": "规则已停用", "severe-congestion": "严重拥塞",
  "pinned-to-other-path": "已手动锁定其他路径", "score-below-threshold": "评分低于门槛",
  "awaiting-consecutive-samples": "等待连续样本", "path-unobserved": "实际路径未知",
  "inspect-current": "检查现有路径", "healthy-current": "维持现有路径",
  valid: "已测量", missing: "数据不足", stale: "数据过期", unsupported: "暂不支持", ambiguous: "计量归属待确认",
  bandwidth: "带宽", rtt: "RTT", retransmits: "重传", congestion: "拥塞", connection: "连接状态",
  cpu: "CPU", memory: "内存", stability: "历史稳定性",
  nic: "网卡", "agent-host": "Agent 主机指标", "rule-runtime": "规则运行时",
  "tunnel-probe": "隧道探测", "probe-history": "探测历史",
};

const label = (value: string) => t(labels[value] ?? value);
const number = (value: number | null) => value === null ? "—" : value.toLocaleString(getFormatLocale(), { maximumFractionDigits: 2 });
const time = (value: number | null) => value === null ? "—" : new Date(value).toLocaleString(getFormatLocale());
const tableStyle = "w-full text-left text-sm [&_td]:border-t [&_td]:p-2 [&_th]:p-2";

type Decision = inferRouterOutputs<AppRouter>["smartBalancing"]["overview"]["latest"];
type ResultRow = NonNullable<Decision>["decisions"][number];

function DecisionRows({ rows, rule }: { rows: ResultRow[]; rule: string }) {
  const visible = rule ? rows.filter(row => String(row.ruleId) === rule) : rows;
  return <div className="divide-y">{visible.map(row => (
    <details key={row.ruleId} className="py-3">
      <summary className="cursor-pointer text-sm">
        #{row.ruleId} · {t("推荐路径")} {row.proposed ? "#" + row.proposed : "—"}{row.recommendProtocol && ` (${row.recommendProtocol.toUpperCase()})`} · {label(row.existing.advice)} · {row.peakMbps} Mbps
      </summary>
      <div className="overflow-x-auto"><table className={tableStyle}>
        <thead><tr>{[t("路径"), t("健康评分"), t("可信度"), t("准入原因"), t("剩余容量")].map(title => <th key={title}>{title}</th>)}</tr></thead>
        <tbody>{row.alternatives.map(candidate => <tr key={candidate.id}>
          <td>#{candidate.id}</td><td>{number(candidate.score)}</td><td>{candidate.confidence}%</td>
          <td>{candidate.reasons.map(label).join(" · ") || t("可推荐")}</td>
          <td>{candidate.capacity.map(({ resource, available }) => <div key={resource}>{resource} · {number(available?.upload ?? null)} / {number(available?.download ?? null)} Mbps</div>)}</td>
        </tr>)}</tbody>
      </table></div>
    </details>
  ))}</div>;
}

type Score = NonNullable<Decision>["nodes"][number];
function HealthDetails({ row }: { row: Score }) {
  return <details className="rounded-md border p-3">
    <summary className="cursor-pointer text-sm">{row.name} · {number(row.score)} / 100 · {row.confidence}% · {row.reasons.map(label).join(" · ")}</summary>
    <div className="overflow-x-auto"><table className={tableStyle}>
      <thead><tr>{[t("指标"), t("状态"), t("数据来源"), t("采样时间"), t("健康评分")].map(title => <th key={title}>{title}</th>)}</tr></thead>
      <tbody>{row.detail.map(metric => <tr key={metric.key}><td>{label(metric.key)} · {number(metric.value)}</td><td>{label(metric.status)}</td>
        <td>{metric.source ? label(metric.source) : "—"}</td><td>{time(metric.at)}</td><td>{number(metric.score)}</td></tr>)}</tbody>
    </table></div>
  </details>;
}

function PolicyEditor({ config, section }: { config: BalancingConfig; section: "groups" | "paths" | "capacity" | "policy" }) {
  const utils = trpc.useUtils();
  const [mode, setMode] = useState(config.mode);
  const [text, setText] = useState(() => JSON.stringify(section === "policy"
    ? { weights: config.weights, rules: config.rules, stability: config.stability } : config[section], null, 2));
  const [failure, setFailure] = useState("");
  const save = trpc.smartBalancing.save.useMutation({
    onSuccess: () => {
      void utils.smartBalancing.config.invalidate();
      void utils.smartBalancing.overview.invalidate();
    },
  });
  const saveSection = () => {
    try {
      const input = JSON.parse(text);
      const next = balancingConfig.safeParse(section === "policy"
        ? { ...config, weights: input.weights, rules: input.rules, stability: input.stability, mode }
        : { ...config, [section]: input });
      if (!next.success) {
        setFailure(next.error.issues.map(issue => issue.path.join(".") + " · " + issue.message).join("\n"));
        return;
      }
      setFailure("");
      save.mutate(next.data);
    } catch { setFailure(t("配置 JSON 格式无效")); }
  };
  const hints = {
    groups: "组包含 id、name、role 和 members。成员通过 hostId 关联现有主机，可设置 weight、priority、backup 和 excluded。",
    paths: "路径绑定入口组、出口组和已有隧道。填写 IPv4 出口、协议与目标白名单。",
    capacity: "安全预留默认 25%。共享上游按成员节点的实测负载扣除容量。",
    policy: "规则通过 ruleId 与 pathIds 定义候选路径。可设置正常和突增码率、人工锁定及防抖策略。",
  } as const;
  return <div className="grid gap-3">
    {section === "policy" && <label className="flex items-center gap-3 text-sm">{t("调度模式")}
      <select className="rounded-md border bg-background p-2" value={mode} onChange={event => setMode(event.target.value === "shadow" ? "shadow" : "off")}>
        <option value="off">{t("关闭")}</option><option value="shadow">{t("影子模式")}</option>
      </select>
    </label>}
    {section === "capacity" && <Link className="text-sm text-primary hover:underline" href="/monitoring/hosts">{t("配置主机带宽")}</Link>}
    <p className="text-sm text-muted-foreground">{t(hints[section])}</p>
    <label className="grid gap-2 text-sm">{t("配置 JSON")}
      <Textarea rows={15} className="font-mono" spellCheck={false} value={text} onChange={event => setText(event.target.value)} />
    </label>
    <div className="flex items-center gap-3">
      <Button onClick={saveSection} disabled={save.isPending}>{t("保存")}</Button>
      {save.isSuccess && <span role="status" className="text-sm">{t("已保存")}</span>}
    </div>
    {(failure || save.error) && <pre role="alert" className="whitespace-pre-wrap break-all text-sm text-destructive">{failure || save.error?.message}</pre>}
  </div>;
}

function History() {
  const logs = trpc.smartBalancing.logs.useQuery(undefined, { refetchInterval: 30_000 });
  const [selected, setSelected] = useState<number>();
  const [reserve, setReserve] = useState("");
  const [score, setScore] = useState("");
  const [policy, setPolicy] = useState<{ reservePercent?: number; minimumScore: number }>({ minimumScore: 0 });
  const at = selected ?? logs.data?.[0]?.at;
  const replay = trpc.smartBalancing.replay.useQuery({ at: at ?? 0, ...policy }, { enabled: at !== undefined });
  return <div className="space-y-4">
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">{t("决策时间")}
        <select className="rounded-md border bg-background p-2" value={at ?? ""} onChange={e => setSelected(Number(e.target.value))}>
          {!logs.data?.length && <option value="">{t("暂无决策记录")}</option>}
          {logs.data?.map(row => <option key={row.at} value={row.at}>{time(row.at)} · {row.recommended}/{row.count}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-sm">{t("安全预留百分比")}<Input value={reserve} onChange={e => setReserve(e.target.value)} type="number" min={0} max={95} /></label>
      <label className="grid gap-1 text-sm">{t("最低评分")}<Input value={score} onChange={e => setScore(e.target.value)} type="number" min={0} max={100} /></label>
      <Button disabled={!at} onClick={() => setPolicy({ reservePercent: reserve ? Number(reserve) : undefined, minimumScore: Number(score || 0) })}>{t("回放策略")}</Button>
    </div>
    {(logs.error || replay.error) && <p role="alert" className="text-destructive">{(logs.error ?? replay.error)?.message}</p>}
    <DecisionRows rows={replay.data?.decisions ?? []} rule="" />
  </div>;
}

function ExitEnrollment() {
  const groups = trpc.hosts.hostGroups.useQuery();
  const options: { id: number; name: string; isEnabled: boolean }[] = groups.data ?? [];
  const configure = trpc.agentTokens.configureDiscovery.useMutation();
  const [group, setGroup] = useState(0);
  const origin = window.location.origin;
  const command = configure.data && group && configure.data.enabled && origin.startsWith("https://")
    ? `curl -4fsS --proto '=https' --connect-timeout 15 '${origin}/api/agent/discovery.sh' | PANEL_URL='${origin}' FORWARDMAX_EXIT_GROUP_ID=${group} bash -s -- '${configure.data.key}'`
    : "";
  return <Card><CardHeader><CardTitle className="text-base">{t("出口组统一安装")}</CardTitle></CardHeader>
    <CardContent className="space-y-2">
      <label className="flex items-center gap-2 text-sm">{t("主机组")}
        <select className="rounded-md border bg-background p-2" value={group} onChange={event => { setGroup(Number(event.target.value)); configure.reset(); }}>
          <option value={0}>—</option>{options.filter(row => row.isEnabled).map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button disabled={!group || configure.isPending} onClick={() => configure.mutate({ exitGroupId: group, enabled: true })}>{t("生成安装命令")}</Button>
        <Button variant="outline" disabled={!group || configure.isPending} onClick={() => configure.mutate({ exitGroupId: group, enabled: true, rotate: true })}>{t("更换接入密钥")}</Button>
        <Button variant="outline" disabled={!group || configure.isPending} onClick={() => configure.mutate({ exitGroupId: group, enabled: false })}>{t("关闭统一安装")}</Button>
      </div>
      {configure.error && <p role="alert" className="text-sm text-destructive">{configure.error.message}</p>}
      {command ? <Textarea readOnly value={command} aria-label={t("安装命令")} className="font-mono" />
        : configure.data?.enabled && <p className="text-sm">{t("出口设备组安装需要 HTTPS 面板地址")}</p>}
    </CardContent>
  </Card>;
}

type Execution = inferRouterOutputs<AppRouter>["smartBalancing"]["exitExecution"];

function IsolatedExitPolicy({ config }: { config: Execution["config"] }) {
  const [policy, setPolicy] = useState(() => JSON.stringify(config, null, 2));
  const [parseError, setParseError] = useState(false);
  const utils = trpc.useUtils();
  const save = trpc.smartBalancing.saveExitExecution.useMutation({ onSuccess: () => void utils.smartBalancing.exitExecution.invalidate() });
  return <>
    <Textarea value={policy} spellCheck={false} rows={13} onChange={event => { setPolicy(event.target.value); setParseError(false); }} aria-label={t("出口执行策略")} className="font-mono" />
    <div className="flex gap-2">
      <Button disabled={save.isPending} onClick={() => { try { save.mutate(JSON.parse(policy)); } catch { setParseError(true); } }}>{t("保存")}</Button>
      <Button variant="outline" disabled={save.isPending} onClick={() => save.mutate({ ...config, mode: "off" })}>{t("关闭出口执行")}</Button>
    </div>
    {(save.error || parseError) && <p role="alert" className="text-sm text-destructive">{save.error?.message ?? t("配置 JSON 格式无效")}</p>}
  </>;
}

function ExitExecution() {
  const status = trpc.smartBalancing.exitExecution.useQuery(undefined, { refetchInterval: 5000 });
  if (!status.data?.available) return null;
  const { config, entries, phase, sampledAt, profile } = status.data;
  return <Card><CardHeader><CardTitle className="text-base">{t(profile === "production" ? "生产出口执行" : "隔离出口执行")}</CardTitle></CardHeader>
    <CardContent className="space-y-2">
      <p className="text-sm">{label(phase === "waiting" ? "sampling" : phase)} · {time(sampledAt)}</p>
      {entries.flatMap(entry => entry.policies.map(row => <div className="text-sm" key={`${entry.hostId}:${row.tunnelId}`}>
        #{entry.hostId} → #{row.tunnelId} · {row.policy.exits.map(exit => `${exit.address} (${exit.limit})`).join(" · ")}
      </div>))}
      <IsolatedExitPolicy key={JSON.stringify(config)} config={config} />
    </CardContent>
  </Card>;
}

export default function SmartBalancing() {
  const [location] = useLocation();
  const [ruleFilter, setRuleFilter] = useState("");
  const page = smartBalancingPages.find(item => location.endsWith("/" + item.key)) ?? smartBalancingPages[0];
  const config = trpc.smartBalancing.config.useQuery();
  const overview = trpc.smartBalancing.overview.useQuery(undefined, {
    enabled: ["overview", "nodes", "paths", "capacity"].includes(page.key), refetchInterval: 15_000,
  });
  const latest = overview.data?.latest;
  const editable = page.key === "groups" || page.key === "paths" || page.key === "capacity" || page.key === "policy" ? page.key : undefined;
  if (page.key === "incidents") return <div className="space-y-4"><h1 className="text-2xl font-semibold">{t(page.label)}</h1><ExitIncidents /></div>;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">{t(page.label)}</h1>
      <Badge variant="outline">{config.data ? config.data.mode === "shadow" ? t("影子模式") : t("关闭") : "—"}</Badge>
    </div>
    <Card><CardHeader><CardTitle className="text-base">{t("智能调度")}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {(config.error || overview.error) && <p role="alert" className="text-destructive">{(config.error ?? overview.error)?.message}</p>}
        {page.key === "overview" && <>
          <p className="text-sm text-muted-foreground">{t("建议仅用于评估，已有连接保持原路径。")}</p>
          <p className="text-sm">{overview.data ? label(overview.data.state) : "—"} · {time(latest?.at ?? null)}</p>
          <Input className="max-w-52" aria-label={t("规则编号")} placeholder={t("规则编号")} value={ruleFilter} onChange={e => setRuleFilter(e.target.value.trim())} />
          <DecisionRows rows={latest?.decisions ?? []} rule={ruleFilter} />
          {ruleFilter && latest?.assessments.filter(row => String(row.id) === ruleFilter).map(row =>
            <HealthDetails key={row.id} row={row} />)}
        </>}
        {page.key === "nodes" && <>
          {!latest?.nodes.length && <p className="text-sm text-muted-foreground">{t("暂无评分样本")}</p>}
          {latest?.nodes.map(node => <HealthDetails key={node.id} row={node} />)}
        </>}
        {page.key === "paths" && <div className="overflow-x-auto"><table className={tableStyle}>
          <thead><tr>{[t("路径"), t("配置路径"), t("探测路径"), t("实际连接路径")].map(title => <th key={title}>{title}</th>)}</tr></thead>
          <tbody>{config.data?.paths.map(path => {
            const sample = latest?.observations.find(row => row.candidate.id === path.id)?.candidate;
            const observed = latest?.observations.filter(row => row.candidate.id === path.id && row.candidate.observed) ?? [];
            return <tr key={path.id}><td>{path.name} · #{path.id}</td><td>#{path.entryHostId} → #{path.exitHostId} · {path.exitAddress}</td>
              <td>{time(sample?.probed?.at ?? null)}</td><td>{observed.length ? observed.map(row => "#" + row.ruleId + " · " + row.candidate.observed?.nextHop).join(", ") : t("实际路径未知")}</td></tr>;
          })}</tbody>
        </table>{config.data?.paths.map(path => {
          const score = latest?.observations.find(row => row.candidate.id === path.id)?.candidate.health;
          return score && <HealthDetails key={path.id} row={{ ...score, id: path.id, name: path.name }} />;
        })}</div>}
        {page.key === "capacity" && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{Object.entries(latest?.capacity ?? {}).map(([id, cap]) =>
          <div className="rounded-md border p-2 text-sm" key={id}>{id} · {cap ? number(cap.upload) + " / " + number(cap.download) + " Mbps" : t("容量未确认")}</div>)}</div>}
        {editable && config.data && <PolicyEditor key={editable + JSON.stringify(config.data)} section={editable} config={config.data} />}
        {page.key === "logs" && <History />}
      </CardContent>
    </Card>
    {page.key === "groups" && <ExitEnrollment />}
    {page.key === "policy" && <ExitExecution />}
  </div>;
}
