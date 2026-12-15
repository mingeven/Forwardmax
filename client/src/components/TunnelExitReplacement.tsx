import { useState } from "react";
import { ArrowRightLeft } from "lucide-react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { formatForwardRuleProtocol } from "@shared/forwardTypes";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

type Output = inferRouterOutputs<AppRouter>["tunnels"];
type Preview = Output["previewExitReplacement"];
type Result = Output["replaceExit"][number];
type Host = { id: number; name: string; isOnline?: boolean };

export function TunnelExitReplacement({ hosts }: { hosts: Host[] }) {
  const utils = trpc.useUtils();
  const mutation = trpc.tunnels.replaceExit.useMutation({ retry: false });
  const [open, setOpen] = useState(false);
  const [oldHostId, setOld] = useState("");
  const [newHostId, setNew] = useState("");
  const [rollback, setRollback] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<number[]>([]);
  const [results, setResults] = useState<Record<number, Result>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const busy = loading || mutation.isPending;
  const canPreview = !busy && oldHostId && newHostId && oldHostId !== newHostId;
  const available = (preview ?? []).filter(row => !row.blockers.length && !results[row.tunnelId]);
  const batch = available.filter(row => selected.includes(row.tunnelId)).slice(0, 5);
  const pair = { oldHostId: Number(oldHostId), newHostId: Number(newHostId) };

  function resetPreview() {
    setPreview(undefined);
    setSelected([]);
    setConfirmed(false);
    setError("");
    setResults({});
  }

  async function inspect(undo: boolean) {
    resetPreview();
    setRollback(undo);
    setLoading(true);
    try {
      setPreview(await utils.tunnels.previewExitReplacement.fetch({ ...pair, rollback: undo }, { staleTime: 0, retry: false }));
    } catch {
      setError(t("读取链路失败，请检查主机和权限后重试"));
    } finally {
      setLoading(false);
    }
  }

  async function submit() {
    if (!batch.length || !confirmed || busy) return;
    setConfirmed(false);
    setError("");
    try {
      const applied = await mutation.mutateAsync({
        ...pair, rollback, confirmInterruption: true,
        items: batch.map(({ tunnelId, revision }) => ({ tunnelId, revision })),
      });
      setResults(previous => ({ ...previous, ...Object.fromEntries(applied.map(r => [r.tunnelId, r])) }));
      setSelected([]);
    } catch {
      setError(t("未收到确认。请先查看回滚点和当前链路，再决定是否重试。"));
      setSelected([]);
    } finally {
      void utils.tunnels.invalidate();
      void utils.rules.invalidate();
    }
  }

  function choose(label: string, value: string, setValue: (id: string) => void, other: string) {
    return <label className="grid min-w-0 gap-1 text-sm">{label}
      <Select disabled={busy} value={value} onValueChange={id => { resetPreview(); setValue(id); }}>
        <SelectTrigger aria-label={label}><SelectValue placeholder={t("选择主机")} /></SelectTrigger>
        <SelectContent>
          {hosts.map(host => <SelectItem key={host.id} value={String(host.id)} disabled={String(host.id) === other}>
            #{host.id} {host.name}{host.isOnline === false && ` · ${t("离线")}`}
          </SelectItem>)}
        </SelectContent>
      </Select>
    </label>;
  }

  return <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
    <Button variant="outline" className="gap-2" onClick={() => { resetPreview(); setOpen(true); }}>
      <ArrowRightLeft className="h-4 w-4" />{t("批量替换出口")}
    </Button>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{t("批量替换出口")}</DialogTitle>
        <DialogDescription>{t("仅处理固定出口隧道。共享同一隧道的规则会一起变更，现有 TCP 连接可能中断。请在维护窗口先试一条。")}</DialogDescription>
      </DialogHeader>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        {choose(t("原出口"), oldHostId, setOld, newHostId)}
        {choose(t("新出口"), newHostId, setNew, oldHostId)}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!canPreview} onClick={() => inspect(false)}>{t("预览替换")}</Button>
        <Button variant="outline" disabled={!canPreview} onClick={() => inspect(true)}>{t("查看回滚点")}</Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("每条隧道只保留最近一次替换。回滚时保持原、新出口的选择顺序不变。预检只核对面板记录及 Agent 在线状态，无法确认外部端口占用或实际连通。")}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {loading && <p role="status">{t("正在检查…")}</p>}
      {preview && <>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
          <span>{rollback ? t("回滚到原出口") : t("替换到新出口")} #{rollback ? oldHostId : newHostId} · {preview.length} {t("条隧道")}</span>
          {!!available.length && <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
            setConfirmed(false);
            setSelected(available.slice(0, 5).map(row => row.tunnelId));
          }}>{t("选中前 5 条可用隧道")}</Button>}
        </div>
        {!preview.length && <p className="text-sm text-muted-foreground">{rollback ? t("这对主机没有可用的回滚记录") : t("没有关联的出口隧道")}</p>}
        {!!preview.length && <div className="max-h-[36dvh] space-y-2 overflow-y-auto">
          {preview.map(row => {
            const result = results[row.tunnelId];
            const checked = selected.includes(row.tunnelId);
            return <section key={row.tunnelId} className="space-y-1 rounded-lg border p-3 text-sm">
              <label className="flex gap-2 break-all font-medium">
                <input type="checkbox" checked={checked} disabled={busy || !!row.blockers.length || !!result || (!checked && selected.length >= 5)}
                  onChange={() => {
                    setConfirmed(false);
                    setSelected(checked ? selected.filter(id => id !== row.tunnelId) : [...selected, row.tunnelId]);
                  }} />
                #{row.tunnelId} {row.name} · {row.mode} → {row.address || t("未知")}:{row.ports.join(", ")}
              </label>
              {!!row.blockers.length && <p className="text-destructive">{row.blockers.join("，")}</p>}
              {result && <p role="status" className={result.ok ? "text-primary" : "text-destructive"}>{result.message}</p>}
              {!result && <p className="text-xs text-muted-foreground">
                {t("当前出口上报")} · {row.currentExitReady == null ? t("未知") : row.currentExitReady ? t("运行中") : t("未运行")}
              </p>}
              {row.rules.map(rule => <div key={rule.id} className="flex flex-wrap justify-between gap-1 break-all text-xs text-muted-foreground">
                <span>#{rule.id} {rule.name} · {formatForwardRuleProtocol(rule.protocol)} :{rule.port}</span>
                <span>{result ? !result.ok ? t("请核对配置") : !rule.enabled ? t("保持停用") : t("已保存，待上报")
                  : !rule.enabled ? t("已停用") : rule.running ? t("运行中") : t("未确认运行")}</span>
              </div>)}
            </section>;
          })}
        </div>}
        {!!available.length && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" disabled={busy || !batch.length} checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          {t("已核对所选规则，接受连接可能中断")}
        </label>}
        <DialogFooter>
          <Button disabled={!batch.length || busy || !confirmed} onClick={submit}>
            {rollback ? t("确认回滚") : t("确认替换")} · {batch.length} {t("条隧道")}
          </Button>
        </DialogFooter>
      </>}
    </DialogContent>
  </Dialog>;
}
