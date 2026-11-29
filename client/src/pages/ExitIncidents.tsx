import { Link } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getFormatLocale, t } from "@/i18n";
import { trpc } from "@/lib/trpc";

const labels: Record<string, string> = {
  live: "主控策略有效", off: "关闭", autonomous: "入口本地自治", expired: "自治已到期",
  probing: "等待连续探测", quarantined: "已摘除", ready: "探测通过", withheld: "暂停分配",
  "exit-unreachable": "出口数据路径不可达", "exit-recovered": "出口探测恢复",
  "exit-flapping": "出口反复异常，延长隔离", "target-unreachable": "出口确认无法连接目标",
  "exit-setup-unverified": "出口未确认目标就绪", "control-lease-expired": "主控策略租约到期",
  "control-lease-renewed": "主控策略重新同步", "new-connection-recovered": "新连接已通过备用出口",
  "entry-control-unreachable": "入口控制链路失联", "exit-control-unreachable": "出口控制链路失联",
  "exit-runtime-unconfirmed": "出口运行时状态未确认", "no-healthy-exit": "没有可用出口",
  "rule-runtime-unavailable": "转发规则运行异常", "business-surge": "业务流量增长",
  "severe-congestion": "严重拥塞",
};
const label = (value: string) => t(labels[value] ?? value);
const time = (at: number) => new Date(at).toLocaleString(getFormatLocale());

function RuleLinks({ ids }: { ids: number[] }) {
  return <span className="inline-flex flex-wrap gap-2">{ids.map(id =>
    <Link key={id} href={`/monitoring/rules?ruleId=${id}`} className="text-primary hover:underline">#{id}</Link>)}</span>;
}

export default function ExitIncidents() {
  const query = trpc.smartBalancing.exitIncidents.useQuery(undefined, { refetchInterval: 5000 });
  if (query.error) return <p role="alert" className="text-destructive">{query.error.message}</p>;
  if (!query.data) return <p className="text-sm text-muted-foreground">{t("加载中")}</p>;
  if (!query.data.available || !query.data.entries.length) return <p className="text-sm text-muted-foreground">{t("隔离出口容灾已关闭")}</p>;
  return <div className="space-y-4">
    {query.data.incidents.length > 0 && <Card>
      <CardHeader><CardTitle className="text-base">{t("当前异常")}</CardTitle></CardHeader>
      <CardContent className="divide-y">{query.data.incidents.map(row => <div className="space-y-1 py-2 text-sm" key={`${row.tunnelId}:${row.type}:${row.hostId}:${row.ruleIds.join(",")}`}>
        <div>{label(row.type)} · {t("入口")} #{row.entryId} · {t("隧道")} #{row.tunnelId}{row.hostId ? ` · #${row.hostId}` : ""}</div>
        <div className="text-muted-foreground">{time(row.since)} · <RuleLinks ids={row.ruleIds} /></div>
      </div>)}</CardContent>
    </Card>}
    {query.data.entries.map(entry => <Card key={entry.tunnelId}>
      <CardHeader><CardTitle className="flex flex-wrap items-center gap-2 text-base">
        {t("入口")} #{entry.entryId} · {t("隧道")} #{entry.tunnelId}
        <Badge variant="outline">{entry.report ? label(entry.report.state) : t("等待入口报告")}</Badge>
        {entry.report?.stale && <Badge variant="outline">{t("数据过期")}</Badge>}
      </CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div>{t("配置规则")} <RuleLinks ids={entry.ruleIds} /></div>
        {entry.report?.since && <p className="text-muted-foreground">{time(entry.report.since)}</p>}
        {entry.report?.endpoints.map(exit => <div key={exit.address} className="flex flex-wrap items-center gap-2 rounded-md border p-2">
          <span>{exit.address}</span><Badge variant="outline">{label(exit.state)}</Badge>
          <span>{t("当前连接")} {exit.active}</span>
        </div>)}
        {Boolean(entry.report?.faults.length) && <div className="divide-y">{[...entry.report!.faults].reverse().map((fault, index) => <div key={`${fault.at}:${index}`} className="flex flex-wrap items-center gap-2 py-2">
          <span className="text-muted-foreground">{time(fault.at)}</span><span>{label(fault.type)}</span>
          {fault.address && <span>{fault.address}</span>}
          {fault.ruleId && <RuleLinks ids={[fault.ruleId]} />}
          {fault.since && <span>{Math.max(0, (fault.at - fault.since) / 1000).toFixed(1)} s</span>}
        </div>)}</div>}
      </CardContent>
    </Card>)}
  </div>;
}
