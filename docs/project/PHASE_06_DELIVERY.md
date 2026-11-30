# Phase 06 产品交付

交付分支 `feature/phase-06-delivery` 继承 Phase 05.1 的 `597578f`。本阶段交付安装及运维入口、快速验收工具和候选工件。L3 通过后，CI 使用同一批双架构工件发布独立标签的候选版。正式版本等待人工审核，稳定发布保护保持生效。[Phase 05.1 实测](PHASE_05_1_STABILITY.md)

## 出口执行安全边界

| 检查项 | 当前边界 |
| --- | --- |
| 生产控制 | 默认模式为 `off`。隔离选项需要主控及入口 Agent 明确设置 `FORWARDMAX_ISOLATED_EXIT_EXECUTION=1`。启用容灾还需要双方的 `FORWARDMAX_ISOLATED_EXIT_RESILIENCE=1`。正式部署模板沿用关闭状态。 |
| IPv4 目标 | 主控及 FXP 独立检查 IPv4 字面量。隔离执行只接受 RFC 1918、回环及 `198.18.0.0/15` 的地址。公网 IPv4、IPv6 及域名均不满足此执行模式。许可网段可能和现有私网重叠，验收必须使用新建的独立网络。 |
| 拓扑 | 按管理员配置的隧道、入口、出口组、规则及成员匹配。只允许一个固定入口、正向 FXP v1 直连、无中转，实际拨号只能取该规则已配置的端点。生产授权范围、允许列表管理和跨网路由隔离仍是独立审核事项。 |
| 身份 | 节点通过已有加密和认证的控制请求取得自己的策略。组登记只用于领取单节点凭据。FXP 接收策略使用私有 Unix socket，并核对隧道端点。 |
| 租约与容量 | 主控只发送近期生成的策略，FXP 租约为 25 秒。容量按配置入口数分片，自治有时间和名额上限。已占用的连接计入共享上游配额。整机启动后受管规则须取得新租约才能接纳连接。 |
| 停止及回退 | 关闭出口执行后，经认证的空策略清除隔离租约和受管标记，新的连接使用已配置的静态路径。操作前确认静态目标健康。主控不可达时，现有连接维持原路径，受管新连接受自治窗口和配额限制，过期后拒绝。节点本地应急清除同样会恢复静态路径。 |
| 协议 | 自动执行仅覆盖该拓扑中的 FXP v1 TCP 新连接。UDP、Guard 和 GOST 沿用既有转发规则和可用监控；GOST 作为规则类型接入 FXP 隧道时，自动选路仍发生在 FXP。已有 TCP 的重连属于新的接入。 |

生产启用须由有权限的运营者记录明确授权、目标 IPv4、入口与出口身份、每条规则的允许路径、共享容量和停止责任人。隔离测试记录不可用于开放生产执行。当前交付只提供经管理员批准的隔离启用及回退路径，生产授权记录需待人工审核。

对应实现位于 `server/smartBalancing/exitExecution.ts`、`server/agentHeartbeatRoute.ts`、`agent/tcp_exit_policy.go`、`forwardx-fxp/tcp_exit_policy.go` 和 `forwardx-fxp/tcp_exit_resilience_cache.go`。[故障与回退](EXIT_RESILIENCE.md) · [运维命令](DEPLOYMENT.md#phase-06-校验安装与运维)

## 管理界面复核

服务器实时监控查看接口入站、出站、采样时间、在线及资源占用。转发监控使用规则计量边界，按主播或规则查看 Mbps、趋势及实测 TCP 出口。配置路径、探测路径、实际连接是三个不同字段。GOST 下一跳等不可观测指标依旧显示缺失或未知。智能调度内的设备组、策略与故障页继续沿用管理员授权；默认关闭时故障页显示隔离容灾关闭。异常事件可回到对应规则，历史趋势使用已有持久化查询。[用户操作](USER_MANUAL.md#出口设备组与故障处置)

浏览器复测在候选 AMD64 镜像上登录后访问七个管理页面，确认已有节点仍可见、告警页可访问，调度策略默认关闭且仅提供关闭与影子模式。相同面板账户、转发规则和旧版 Agent 身份通过 SQLite 升级和备份回滚。首次工作流的浏览器夹具未完成页面核对，复测修正导航等待与默认关闭状态的断言，复用同一镜像。[浏览器与 SQLite 复测](https://github.com/mingeven/Forwardmax/actions/runs/46350847493) · [流量和事件证据](MONITORING_ACCEPTANCE.md)

## 三级快速验收

- L1 验证受影响模块、类型和交付工件。Go 定向测试保留堆分布，作为快速资源排查证据。
- L2 只回归与改动有关的安装、升级、UI、控制或运行时路径，目标 3～5 分钟。已有长测和未改变的行为沿用对应历史证据。
- L3 在独立 CI runner 执行 10 分钟满载和 15 分钟低负载，并完成必要的配置、真实拥塞及故障注入。只改文档时跳过全量网络压测。未经人工授权，各专项持续负载窗口不得超过 30 分钟。

Phase 05.1 已通过的 60 分钟证据继续保留。24 小时运行不再是发布条件，短验收仅覆盖本节定义的窗口。长期结果在后续授权灰度中观察。[历史证据](PHASE_05_1_STABILITY.md)

## 一键运行 L3

项目优先使用隔离的 GitHub Actions AMD64 runner。手工复现可使用现有独立授权 Linux AMD64 测试机，例如 Ubuntu 22.04 或 24.04。需要系统级 systemd、rootful Docker、可写 cgroup v2、两核以上及至少 1.5 GiB 可用内存。测试组实际限制为两核、1 GiB、无 Swap；额外内存供宿主及负载发送端使用。安装 Node.js 22、Python 3.9 或以上、Git、iproute2、sudo 和内核现有的 netem/prio/u32 支持。确认此主机无现有业务，且测试网段 `198.18.93.0/24` 与 `198.18.94.0/24` 空闲。预检拒绝运行中的 Docker 容器及冲突路由，并核对实际可用的资源和故障注入能力。

从同一 GitHub Actions 运行下载 `tested-image-amd64` 和候选元数据。根据 `amd64.sha256`、`amd64.identity.json` 记录审核过的归档 SHA、OCI 源码 SHA 和面板版本。检出审核过的夹具提交，与镜像相同的源码提交可同时用于两个 SHA 参数。归档使用含 `forwardmax:ci` 标签的原始 `amd64.tar`。以下入口会验证哈希、版本、源码祖先及产品路径差异，再以独立 systemd 单元运行。

```bash
sudo scripts/qualify-forwardmax.sh start --dedicated-test-host \
  "$RUN_DIR" "$AMD64_TAR" "$AMD64_ARCHIVE_SHA256" \
  "$IMAGE_SOURCE_SHA" "$FIXTURE_SOURCE_SHA" "$PANEL_VERSION"
sudo scripts/qualify-forwardmax.sh status "$RUN_DIR"
sudo journalctl -u "$(sudo cat "$RUN_DIR/unit.txt")" -f
```

`RUN_DIR` 指向新目录，其上级目录须已存在。执行过程覆盖真实 IPv4 隔离网络、四节点 120 条规则、24 路业务加两路专项 TCP、10 分钟压力及 15 分钟低负载。断开 SSH 后单元独立运行。结果包括 CPU、RSS、文件描述符、SQLite 主库/WAL、控制通道及监控正文流量。进程重启会作为 CPU 样本边界，Guard 资源继续计入 Agent。3% 单核、50 MiB 和 100 Kbps 分别输出目标状态。CPU 3% 为参考指标。低负载阶段还循环创建、关闭专项 TCP，记录前后的资源计数。失败或证据不全的作业返回非零。

```bash
sudo scripts/qualify-forwardmax.sh report "$RUN_DIR"
sudo bash -c 'cd -- "$1" && sha256sum --check --strict SHA256SUMS' bash "$RUN_DIR"
```

候选发布校验 `qualificationPassed`、退出码、两段实测时长、原始记录哈希及镜像身份。人工审核时核对 Agent 的真实资源趋势和生产授权边界。当前开发容器采用 rootless Docker，快速网络验收使用隔离托管 runner，无需另购测试机。[兼容性](COMPATIBILITY.md) · [资源基线](RESOURCE_BENCHMARK.md)

## 交付核对

- [x] 冻结既有数据面和监控机制，核对生产关闭、隔离范围、租约和回退。
- [x] 提供主控和 Agent 工件校验入口、网络预检及独立 L3 入口。
- [x] 整理新装、升级、备份、恢复、卸载、回滚、日常操作和排障说明。
- [ ] 核对最终 CI 工件与候选交付清单。
- [ ] 完成 L3 的 10 分钟压力、15 分钟低负载及资源趋势复核。
- [ ] 核对候选版 OCI 注册表索引摘要、清单、版本和双架构 SBOM。正式版另经人工批准。

[部署和版本运维](DEPLOYMENT.md#phase-06-校验安装与运维) · [故障处理](USER_MANUAL.md#出口设备组与故障处置) · [自有发布流程](SELF_HOSTED_RELEASE.md)
