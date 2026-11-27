import { Link } from "wouter";
import { Activity } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/lib/trpc";
import { getFormatLocale, t } from "@/i18n";

export default function MonitoringDashboard() {
  const query = trpc.monitoring.snapshot.useQuery({ view: "overview" }, {
    refetchInterval: 9_000, refetchIntervalInBackground: false, retry: false,
  });
  const data = query.data;
  const number = (value: number | null | undefined) => value == null ? "—" : value.toLocaleString(getFormatLocale(), { maximumFractionDigits: 2 });
  return <Card>
    <CardHeader className="flex flex-row items-center justify-between gap-3 p-4">
      <CardTitle className="flex items-center gap-2 text-base"><Activity className="size-4 text-primary" />{t("实时监控")}</CardTitle>
      <Link className="text-xs text-primary hover:underline" href="/monitoring/hosts">{t("打开监控中心")}</Link>
    </CardHeader>
    <CardContent className="space-y-3 px-4 pb-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {([
          ["业务上传", data?.totals.upload == null ? "—" : number(data.totals.upload) + " Mbps"],
          ["业务下载", data?.totals.download == null ? "—" : number(data.totals.download) + " Mbps"],
          ["高负载主机", data?.totals.overloaded ?? "—"],
          ["异常规则", data?.totals.problems ?? "—"],
        ] as const).map(([key, value]) => <div className="rounded-lg border bg-muted/15 p-2.5" key={key}>
          <p className="text-xs text-muted-foreground">{t(key)}</p><p className="mt-1 font-mono text-sm font-medium">{value}</p>
        </div>)}
      </div>
      {query.error && <p role="alert" className="text-xs text-destructive">{t("监控数据更新失败")}</p>}
      {data && <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <span>{t("已测量规则")} {data.totals.measured} / {data.totals.enabled}</span>
        <span>{t("容量未确认")} {data.totals.capacityUnknown}</span>
        <Link className="text-primary hover:underline" href="/monitoring/events">{t("异常事件")} · {data.totals.bursts}</Link>
        {data.overviewHosts.filter(host => host.capacity.status === "warning" || host.capacity.status === "critical").map(host =>
          <Link key={host.id} className="text-primary hover:underline" href={`/monitoring/rules?hostId=${host.id}`}>{host.name} · {number(host.capacity.peak)}%</Link>)}
      </div>}
    </CardContent>
  </Card>;
}
