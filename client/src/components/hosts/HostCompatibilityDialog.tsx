import { t, getFormatLocale } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { agentCompatibilityTarget } from "@shared/hostCompatibility";
import { FORWARDX_RUNTIME_VERSION } from "@shared/runtimeBuild";
import { isAgentVersionBehind } from "./hostDisplay";

type HostCompatibilityDialogProps = {
  host: { id: number; name: string } | null;
  latestAgentVersion: string;
  onOpenChange: (open: boolean) => void;
};

const maintenanceWindows = {
  "ubuntu:20.04": { year: 2025, month: 5, coverage: "standard" },
  "ubuntu:22.04": { year: 2027, month: 5, coverage: "standard" },
  "ubuntu:24.04": { year: 2029, month: 5, coverage: "standard" },
  "debian:11": { year: 2026, month: 8, coverage: "lts" },
  "debian:12": { year: 2028, month: 6, coverage: "lts" },
  "debian:13": { year: 2030, month: 6, coverage: "lts" },
} as const;

function osMaintenanceStatus(osId: string, osVersion: string) {
  const key = `${osId}:${osVersion}`;
  if (!Object.hasOwn(maintenanceWindows, key)) return t("维护状态未知");
  const window = maintenanceWindows[key as keyof typeof maintenanceWindows];
  if (Date.now() >= Date.UTC(window.year, window.month, 1)) {
    return window.coverage === "standard"
      ? t("标准维护已结束，请确认 Ubuntu ESM 覆盖")
      : t("免费 LTS 已结束，请确认 ELTS 覆盖");
  }
  return window.coverage === "standard"
    ? t("标准维护至 {0} 年 {1} 月", [window.year, window.month])
    : t("发行版维护及 LTS 计划至 {0} 年 {1} 月", [window.year, window.month]);
}

export default function HostCompatibilityDialog({ host, latestAgentVersion, onOpenChange }: HostCompatibilityDialogProps) {
  const { data, isError, isLoading } = trpc.hosts.compatibility.useQuery(
    { hostId: host?.id ?? 0 },
    { enabled: !!host, refetchInterval: host ? 30_000 : false },
  );
  const target = data && agentCompatibilityTarget(data);
  const maintenance = data && osMaintenanceStatus(data.osId, data.osVersion);
  const versionComparable = [data?.agentVersion, latestAgentVersion].every(value => /^v?\d+\.\d+\.\d+(?:[-.+][a-z0-9.-]+)?$/i.test(value ?? ""));
  const needsUpgrade = versionComparable && isAgentVersionBehind(data?.agentVersion, latestAgentVersion);
  const unknown = t("未上报");
  const targetLabel = target === "target" ? t("列入 Agent 兼容目标")
    : target === "extended" ? t("扩展目标，需主机实测")
      : target === "outside" ? t("超出当前兼容目标")
        : t("兼容性未知");
  const details = data && [
    [t("操作系统"), data.osName || [data.osId, data.osVersion].filter(Boolean).join(" ")],
    [t("Agent 平台与架构"), [data.platform, data.arch].filter(Boolean).join(" / ")],
    [t("内核版本"), data.kernel],
    [t("Agent 版本"), data.agentVersion],
    [t("已安装 GOST 运行时版本"), data.gostVersion],
    [t("已安装 FXP 版本"), data.fxpVersion],
    [t("系统安全维护"), maintenance],
    [t("Agent 更新"), !versionComparable ? t("更新状态未知") : needsUpgrade
      ? t("发现较新版本 {0}", [latestAgentVersion])
      : t("未发现较新版本")],
  ];

  return (
    <Dialog open={!!host} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85svh] overflow-y-auto sm:max-w-[36rem]">
        <DialogHeader>
          <DialogTitle>{t("主机兼容性")}</DialogTitle>
          <DialogDescription>{host?.name}</DialogDescription>
        </DialogHeader>
        {isLoading && <p role="status" className="text-sm text-muted-foreground">{t("正在读取兼容性信息")}</p>}
        {isError && <p role="alert" className="text-sm text-destructive">{t("无法读取兼容性信息")}</p>}
        {data && details && <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{targetLabel}</Badge>
            <span className="text-xs text-muted-foreground">
              {data.reportedAt === null ? t("兼容性遥测暂未上报") : t("上次上报 {0}", [new Date(data.reportedAt).toLocaleString(getFormatLocale())])}
              {data.stale && ` · ${t("数据已过期")}`}
            </span>
          </div>
          <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            {details.map(([key, value]) => (
              <div key={key} className="sm:contents">
                <dt className="text-muted-foreground">{key}</dt>
                <dd className="break-all">{value || unknown}</dd>
              </div>
            ))}
          </dl>
          <div className="space-y-2">
            <p className="text-sm">{t("转发工具探测")}</p>
            <ul className="flex flex-wrap gap-1.5">
              {data.tools.map(({ type, status }) => (
                <li key={type}>
                  <Badge variant="outline" className="text-xs">
                    {type} · {status === "available" ? t("已发现") : status === "missing" ? t("未发现") : t("未知")}
                  </Badge>
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-1 text-sm text-muted-foreground">
            <p>{t("兼容目标与工具探测仅作为部署依据，转发能力以该主机实测为准。")}</p>
            {needsUpgrade && <p className="text-amber-600 dark:text-amber-400">{t("安装升级前请核验系统维护状态和转发依赖。")}</p>}
            {data.gostVersion && data.gostVersion !== FORWARDX_RUNTIME_VERSION && <p className="text-amber-600 dark:text-amber-400">{t("GOST 运行时版本与面板固定版本 {0} 不同。", [FORWARDX_RUNTIME_VERSION])}</p>}
          </div>
        </>}
      </DialogContent>
    </Dialog>
  );
}
