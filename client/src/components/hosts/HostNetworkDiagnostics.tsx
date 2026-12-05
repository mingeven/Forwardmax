import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { copyTextToClipboard } from "@/lib/clipboard";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { activeClientEntries, clientEntryIPv4, type ClientEntryConfig } from "@shared/clientEntryAddresses";

const labels = {
  offline: "Agent 离线", unsupported: "当前 Agent 或接入方式不支持网络诊断", idle: "尚未采集",
  timeout: "未收到 Agent 诊断结果，可重试", pending: "等待 Agent 采集", ready: "已采集", stale: "此前的诊断结果已过期",
} as const;

export default function HostNetworkDiagnostics({ hostId, entries }: { hostId: number; entries: ClientEntryConfig }) {
  const [expanded, setExpanded] = useState(false);
  const utils = trpc.useUtils();
  const status = trpc.hosts.networkDiagnostics.useQuery({ hostId }, {
    enabled: expanded, refetchInterval: query => query.state.data?.status === "pending" ? 2_000 : 15_000,
  });
  const request = trpc.hosts.requestNetworkDiagnostics.useMutation({
    onSuccess: value => utils.hosts.networkDiagnostics.setData({ hostId }, value), onError: error => toast.error(error.message),
  });
  const { report, status: state, receivedAt } = status.data ?? {};
  const unknown = t("未采集或不支持");
  const routeBlocks = report ? [
    [t("默认 IPv4 路径（内核查路由）"), report.defaultRoute],
    [t("IPv4 策略路由规则"), report.rules],
    [t("全部 IPv4 路由表"), report.routes],
    [t("本机 IPv4 监听（含非转发服务）"), report.listeners],
  ] as const : [];
  const local = new Set(report?.interfaces?.flatMap(iface => iface.addresses?.map(value => value.split("/")[0]) ?? []) ?? []);
  function entryStatus(address: string) {
    if (!clientEntryIPv4(address)) return t("域名地址");
    if (!report?.interfaces || report.interfaces.some(iface => !iface.addresses)) return unknown;
    return local.has(address) ? t("本机已配置地址") : report.truncated ? unknown : t("非本机 IPv4，可能为上游映射");
  }

  async function copyReport() {
    if (!report) return;
    const addresses = new Map<string, string>();
    function redact(line: string) {
      return line.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, address => {
        if (address === "0.0.0.0") return address;
        if (!addresses.has(address)) addresses.set(address, `[IPv4-${addresses.size + 1}]`);
        return addresses.get(address)!;
      });
    }
    const output = [
      `${t("实际公网 IPv4 出口")} ${report.publicIPv4 || unknown}`,
      `rp_filter(all) ${report.rpFilter || unknown}`,
      ...(report.interfaces?.map(iface => `${iface.name} ${iface.up ? "UP" : "DOWN"} carrier=${iface.carrier || "?"} rp_filter=${iface.rpFilter || "?"} ${(iface.addresses ?? []).join(" ")}`) ?? [unknown]),
      ...routeBlocks.flatMap(([label, rows]) => [label, ...(rows ?? [unknown])]),
    ].map(redact).join("\n");
    if (await copyTextToClipboard(output)) toast.success(t("已复制脱敏诊断"));
    else toast.error(t("复制失败"));
  }

  return <details className="rounded-lg border p-3" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">{t("只读网络诊断")}</summary>
    {expanded && <div className="mt-3 space-y-3 text-sm">
      <p className="text-xs text-muted-foreground">{t("采集内核与 IPv4 监听快照，并向 IP 回显服务发出一次 IPv4 HTTPS 请求。监听、路由和网卡状态无法证明运营商入口可达或回程正常。")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={!state || state === "pending" || state === "offline" || state === "unsupported" || request.isPending} onClick={() => request.mutate({ hostId })}>{t("采集诊断")}</Button>
        {report && <Button type="button" size="sm" variant="outline" onClick={() => void copyReport()}>{t("复制脱敏诊断")}</Button>}
        <span className="text-muted-foreground">{state ? t(labels[state]) : t("正在读取诊断状态")}{receivedAt ? ` · ${new Date(receivedAt).toLocaleString()}` : ""}</span>
      </div>
      {status.error && <p className="text-destructive" role="alert">{status.error.message}</p>}
      {activeClientEntries(entries).map(({ label, address }) => <p key={address} className="break-all text-xs">{label} · {address} · {entryStatus(address)} · {t("公网入口未验证")}</p>)}
      {report && <>
        <p>{t("实际公网 IPv4 出口")} <code>{report.publicIPv4 || unknown}</code> · rp_filter(all) <code>{report.rpFilter || unknown}</code></p>
        {report.truncated && <p className="text-xs text-muted-foreground">{t("结果超过长度限制，已截断。")}</p>}
        <dl className="space-y-2">
          {report.interfaces?.map(iface => <div key={iface.name} className="break-all rounded-md bg-muted/40 p-2">
            <dt className="font-medium">{iface.name} · {iface.up ? "UP" : "DOWN"} · {t(iface.carrier === "1" ? "链路已连接" : iface.carrier === "0" ? "链路未连接" : "链路未知")}</dt>
            <dd>{iface.addresses?.join(", ") || (iface.addresses ? t("无 IPv4 地址") : unknown)} · rp_filter {iface.rpFilter || unknown}</dd>
          </div>) ?? <p>{unknown}</p>}
        </dl>
        {routeBlocks.map(([label, rows]) => <div key={label}>
          <p className="font-medium">{label}</p>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/40 p-2 text-xs">{rows?.join("\n") || (rows ? t("无记录") : unknown)}</pre>
        </div>)}
      </>}
    </div>}
  </details>;
}
