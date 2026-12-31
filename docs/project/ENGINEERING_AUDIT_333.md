# ForwardMax 工程质量审计 · 第一阶段

**审计结论**　保留 2.3.333 候选和现有部署状态。没有证据支持重写转发内核。优先评审 Guard 单向 UDP 会话、TCP 半关闭、主备目标并发更新、IPv4 边界、旧规则清理与 FXP 监控覆盖。未变更代码、配置、数据库结构、发布标签或生产系统。

[逐项问题、验证方法与修复边界](ENGINEERING_FINDINGS_333.md) · [历史任务、现场验收和性能试验计划](ENGINEERING_TEST_PLAN_333.md) · [原始记录及复现入口](evidence/quality-333/README.md)

## 一、基线与可追溯性

2026-12-31 在隔离工作区核对。初始本地 `work` 和缓存的 `origin/main` 指向上游 2.3.305（`fad87f16`），工作区干净，默认 fetch 只跟踪 main。显式读取远端分支和标签后，从下表中的 333 开发分支建立文档分支 `feature/quality-audit-phase-01`。本文所有路径和行号以 `e2bcb275` 为准。

| 对象 | 现场核对结果 |
|---|---|
| [332 候选](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.332-ops-rc.1a7530e1) | `1a7530e1750c8a41bf6856b858050522e13409c2`，远端 `feature/operations-332` 头 `53545a72991652cb20da8b101181e320449d030e` 仅追加两份运维文档 |
| [333 候选](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.333-monitor-rc.639abc97) | `639abc97b1510c56fb6e2f7e69d2e30ba8da77f4`。发布于 2026-12-24，非草稿，预发布，清单渠道 test |
| [333 源分支](https://github.com/mingeven/Forwardmax/tree/e2bcb275308ef3075d7c8038209de66ce6eaef4d) | `feature/protocol-monitoring-333` 的 `e2bcb275308ef3075d7c8038209de66ce6eaef4d`。相对候选仅改两份文档及四份证据，无可执行差异。332 分支头是其祖先，累计相差 47 个文件，1,744 行新增、156 行移除 |
| 发布来源 | [主 CI](https://github.com/mingeven/Forwardmax/actions/runs/51498206365) 和 [网卡对照](https://github.com/mingeven/Forwardmax/actions/runs/51498393100) 的 head_sha 均为 `639abc97…`，GitHub API 均返回 success。主流水线 22 成功、10 条件跳过见[发布报告](RELEASE_333.md)。本轮未重发 CI |
| 镜像 | `ghcr.io/mingeven/forwardmax@sha256:c12d1be2a11492a7bc3bce4dfb71afe5ae2afafb5849a1c76edcb68098c662d1`，取自本轮重新下载的发行清单。未重新拉取镜像或重做 SBOM |
| 资产 | [本轮摘要对照](evidence/quality-333/release.json)。清单自身 `c5d305bcf43133b6d1462f0c9066574b544495be603b2c3a3e5e52c79a9d3504`，清单 34 项加自身均匹配 GitHub 35 项资产摘要。独立下载重算其中 5 项，含清单、发行 JSON、RUNTIME_BUILD 及两个 GOST ELF。全量下载重算为上一轮证据 |

| 组件 | 版本及兼容边界 |
|---|---|
| Panel、Web、API | 2.3.333。`package.json`、`shared/versions.ts:1–17`、版本检查和清单一致。Android/iOS 壳 2.4.22，APK 发布字段 2.3.333，本 RC 不含移动端安装包 |
| Agent、Guard | 2.2.233。Guard 跟随 Agent。332、331 对应 2.2.232，330 对应 2.2.231，329 对应 2.2.230。受管端口内核规则最低 2.2.232。旧节点可保留综合数据，不能依版本映射推断协议拆分可用 |
| FXP | `forwardx-fxp/main.go:145` 为 2.2.126，332 为 2.2.125。混合流量应同用 2.2.233 Agent 与 2.2.126 FXP。旧快照缺分量时只能显示可证实的综合值 |
| GOST Runtime | 3.2.6-forwardx.2，上游 3.2.6，源码 `340ba32ef0bebc7293908007cc423dd5f33dd88c`。`shared/runtimeBuild.ts` 与构建记录、两个本地补丁文件的摘要一致。构建记录的 Windows Go 工具链描述和 Linux ELF 目标是不同维度，实查 amd64 / aarch64，运行仅 amd64 |
| 其余组件 | `scripts/install-agent.sh:26–33` 默认 Mimic 0.7.1、Realm 2.9.4，显式版本、已有工具及可选安装可能不同。WireGuard 库见 `agent/go.mod`，版本 `v0.0.0-20250521234502-f333402bd9cb`。nft、iptables、socat、Nginx Stream、Docker 和外部数据库由环境提供，RC 没有统一实装版本。未登录任何节点读取现场版本 |

## 二、功能保留判断

**代码保留，已运行的专项回归通过，运行质量存在下列例外。** 依据包括 332 → 333 逐文件差异、当前基线的实际执行路径、332 专项重跑和已发布原始记录。未把所有历史工单都判为重新验收通过。

| 范围 | 当前证据及边界 |
|---|---|
| FM-332-01 定位 | `server/hostGeo.ts`、`hostGeoProviders.ts` 和手工位置保留。缓存、限流和备用源走隔离测试，未请求客户服务商 API |
| FM-332-02 客户端地址 | `shared/clientEntryAddresses.ts`、`RuleEntryAddresses.test.tsx`。多入口、默认回退、独立复制仍在，地址列表不产生新的计量源 |
| FM-332-03 自动解析 | `server/forwardGroupDdns.ts`、`hostMultiIp.fixture.ts`。默认关闭与原配置保留，授权、禁用及 IPv4 A 记录回归，不操作公网 DNS |
| FM-332-04 额度与批量出口替换 | `server/hostQuota.ts`、`tunnelExitReplacement.ts`、`operationsFeatures.test.ts`。单网卡额度、预览复查、限定批量和回滚点保留。未切换用户线路 |
| FM-332-05 安装维护 | `scripts/forwardmax.sh` 和维护锁保留。清理预览、有效备份与其他项目保护夹具通过 |
| FM-332-06 异机恢复 | `scripts/lib/forwardmax-recovery.py:34–105` 保留旧路径，新增已核对的 332 镜像到 333 路径。独立目录恢复、坏清单拒绝和升级失败还原通过，未做服务器切换 |
| 333 监控 | `agent/monitoring*.go`、`forwardx-fxp/monitoring.go`、`server/monitoringLive.ts`、`monitoringProtocolHistory.ts`、`client/src/pages/Monitoring.tsx`。保留分协议、原始综合、混合版本缺测、衰减与恢复、历史、国际化和现有导航。实测覆盖与协议历史限制见 Q04、Q06–Q09。未重跑浏览器和全部运营商链路 |
| 早期稳定性约束 | TCPing 抑制和失败重试、有界计数、GOST 单监听回退、历史账号和既有节点兼容路径仍在。329 撤下的 REALITY/HY2 新建和运行、331 取消的在线跨引擎迁移不属于 332/333 缺失功能 |

## 三、架构及数据流

```mermaid
flowchart TD
  UI[浏览器和移动端] --> API[Express / tRPC / 会话与权限]
  API --> DB[(配置 账号 额度 账本 历史)]
  DB --> Plan[期望状态和隧道规划]
  Plan --> Sync[认证心跳 应答 SSE 通知]
  Sync <--> A[Agent 命令队列与本地状态]
  A --> Engines[管理监听器 进程 内核规则]
  Client[固定入口的 IPv4 客户端] --> Engines
  Engines --> Direct[单机目标]
  Engines --> Tunnel[GOST / FXP / WireGuard 等]
  Tunnel --> Exit[中继或出口] --> Target[业务目标]
  Engines --> Snap[原生计数或受管链]
  Snap --> Presence[Agent 快照 心跳]
  Presence --> Live[内存序列 异常检测]
  Live --> History[协议历史与事件] --> DB
  Live --> UI
  Snap --> Billing[按计量端上报 增量去重]
  Tunnel --> Billing
  Billing --> DB
  NIC[选定网卡] --> Presence
  Live --> Decision[容量和策略判断]
  Decision -->|满足授权才续租| Sync
```

**控制链。** `server/index.ts:119–210` 负责启动、请求体限制、反向代理信任、迁移准入、面板路由和数据库健康。`server/_core/context.ts:108–203` 校验会话租约、账号及令牌，数据库异常时不授予权限。`_core/trpc.ts:71–100` 区分用户和管理员，`routers/monitoring.ts:8–24` 使用管理员过程。`routers/rules.crud.ts:1141–1162,1330–1346` 逐资源校验工具、权限和目标。Agent 独立走 `agentAuth.ts:47–126` 的节点身份、授权候选和签名分支，`agentCrypto.ts:91–108` 管理重放记录。保留旧令牌兼容路径。插件、支付回调、MCP、通知机器人和移动 CORS 在控制面，不能用页面菜单代替服务端鉴权。

**下发链。** `server/agentHeartbeatRoute.ts` 结合模板、实际本地状态和 `tunnelRuntimePlan.ts` 生成动作。`agent/actions.go:148–280` 按键协调队列与版本，`managed_configs.go:88–262` 暂存、校验、替换、尝试恢复。`runtime_persistence.go:557–731` 在恢复前重查持久快照。配置文件回滚、进程恢复、旧 TCP 保活是三个独立条件。`agent/http_client.go:15–67` 将同步与 presence 分开，直连使用 tcp4，超时分别为 60 秒和 8 秒。`agent/main.go:3192–3289` 在失败时退避，保持最新样本唤醒。

**数据面。** 主控不承载直播字节。普通端口直转、隧道封装和业务协议分别决定监听、路径和统计。Guard、主备代理在 Agent 进程内，Agent 进程退出会丢失它们持有的连接。主控失联通常不停止已生效静态规则。外置服务、内核规则、Agent 子进程在 Agent 重启时寿命不同，须核对服务管理器和实际 PID。新建连接、重连和普通 TCP 迁移不能等同。

| 引擎或路径 | 代码入口、资源边界和监控 | 本轮判断 |
|---|---|---|
| GOST 默认 TCP、UDP、双协议 | `agent/gost_additive_sync.go:469–517` 局部替换，`gost_traffic.go:98–205` 按端口、规则、协议解析服务。`scripts/runtime-patches/selector/forwardx_failover.go:22–74` 处理节点选择 | 主备标记过期不自动认作已恢复。单监听回滚与实际回环通过，UDP 业务字节可见，无法从该统计证明会话数或实际下一跳 |
| Realm / socat | `server/agentHeartbeatRoute.ts:1117–1145`、`server/agentActionCommands.ts:509–531,653–682`，独立服务，进程监听计量走受管链 | Realm 支持双协议。新 socat 仅 TCP，旧 UDP 保留。依赖缺失、进程启动、计数链健全分别检查 |
| Nginx Stream | `server/agentHeartbeatRoute.ts:339–410` 共享配置，`agent/main.go:6961–6965` 避免把共享配置当独立监听器清理 | 支持 TCP、UDP、双协议，需要 Stream 模块。刷新共享配置的影响须以其他规则长连接验证 |
| nftables / iptables | `server/agentActionCommands.ts:289–381` 使用 IPv4、原始目的端口、方向和所有权标记。`agent/monitoring_protocol_linux.go:8–49` 校验分协议与总量 | 支持 TCP、UDP、双协议。内核字节包含协议开销。旧清理路径见 Q05，不能把 MASQUERADE 解释为逐规则指定 SNAT |
| Guard | `agent/main.go:12928–13275`，TCP 双向复制，UDP 以客户端及回包元信息管理会话，单监听上限 512。`monitoring_guard_linux.go:70–129` 最多跟踪 512 条 TCP 客户端 | 控制面与转发共享 Agent 资源。连接计数、TCP_INFO 采样数和 UDP 关联各有范围。详见 Q01、Q02、Q12 |
| FXP | `forwardx-fxp/main.go:1063–1185,1539–1547,2006–2047,2343–2398`，`v3_session.go`、`udp_direct.go:518–542,576–590`。计入成功送出业务载荷，隧道重封装不再相加 | v1 TCP 新连接可在明确授权下执行出口策略。v3 池、UDP 直传、UDP 封装各自独立。计量按入口，监控 socket 和计费上报分离 |
| 其他隧道与 HTTPS | `agent/wireguard_runtime.go:1477–1526` 使用固定回环后端。`agent/httpsproxy/proxy.go:81–130,208–248` 校验目标并限制出站，独立代理计量 | 不从密文反推内部协议。HTTPS CONNECT 有已公开的 2 小时绝对期限，见[代理规格](HTTPS_PROXY_PHASE01.md)。不等同于普通端口转发的长连接保证 |

**UDP 队列与释放。** `forwardx-fxp/udp_tuning.go:12–30,86–128,366–372` 的单队列上限为 64 包、512 KiB。过期 75 ms 且有更新包才按 superseded 淘汰。规则及进程共享队列预算分别为 16 和 64 MiB（`udp_queue_budget.go:5–65`），与每 socket 内核缓冲、Go 协程栈和分配器保留内存分开。容量策略有 512 / 1024 及每 IP 48 / 64 的软硬阈值。入口、出口和中继按角色持有收发队列。`udp_session_lifecycle.go:8–34` 结合 `main.go:142` 以 5 分钟空闲且无待处理包或 10 分钟停滞回收。分片完成、过期、元数据冲突及淘汰释放预算的竞态用例通过，不能等同真实 10 分钟资源回收实验。Guard 并不使用同一套回收逻辑。

**调度与恢复。** `server/backgroundServices.ts:13–32` 区分后台监控、影子调度与已有授权续租。`smartBalancing/exitAuthorization.ts:9–62` 核对 IPv4、授权文件权限和拓扑，按进程和文件路径缓存。`exitExecution.ts:79–92,148–279` 管理模式、授权、余量、版本和 25 秒租约，每 5 秒执行周期。`forwardx-fxp/tcp_exit_policy.go:236–378` 在新连接占用和释放出口、共享上游额度。超过自治窗口后拒绝受管新连接，不能把租约超时当作自动静态回退。显式退出需确认策略已清除。`tcp_exit_resilience_cache.go:20–139` 处理启动围栏和恢复。主控不可达、业务探测失败、目标不可达和真实线路拥塞是不同证据。

## 四、采样、计费与数据库

| 环节 | 本版实际口径 | 保留与风险 |
|---|---|---|
| 物理网卡 | `agent/monitoring_network.go:45–90` 每秒取选定接口累计值，保留最近三个，约两秒唤醒，过旧批次不发。`server/monitoringLive.ts:186–219` 按进程、接口标识和单调时间处理 | 含非规则业务与协议开销。接口切换需重建基线，公网映射不构成额外流量源 |
| 原生实时 | `agent/monitoring.go:34–135,243–258,313–401` 以连接、UDP 关联或字节增长激活，保持 30 秒。活动目标 1 秒，原生空闲 4 秒，内核存在时最多等 3 秒，空节点 8 秒。队列信号容量 1，最新快照覆盖旧值 | 秒级目标不代表每条规则都能按秒取得读数。压缩和读取成本独立于业务吞吐。无持续抓包 |
| 内核实时 | `server/agentHeartbeatGate.ts:149–159` 计量节奏 10/30 秒，`server/monitoringLive.ts:30–34` 内核新鲜窗口 45 秒 | 复用内核采样，不把唤醒周期当成计数器采集周期，不保证原生级 3 秒告警 |
| 主控接收 | `server/agentHeartbeatRoute.ts:1472–1493`，`monitoringEncoding.ts:3–9`，`monitoringLive.ts:62–77,136–235,383–409` | 验证时序、进程、代次、单调性、协议和。Mbps 为字节差 × 8 ÷ 实际毫秒差 ÷ 1000。过期、缺样与真实 0 分开 |
| 规则与告警 | `server/repositories/monitoringRepository.ts:182–243,285–349`，`monitoringLive.ts:237–382` | 多个候选同时有流量时标记歧义。事件内存最多 1024，约每 3 秒尝试入库。协议历史每 10 秒观察，5 分钟一桶，延后 60 秒落库。风险 Q04、Q06–Q09 |
| 账本 | `agent/metrics.go:886–1059,1182` 持久化待确认批次。FXP 另走 `traffic.go:336–424`。`server/agentReportRoutes.ts:755–1087` 验证身份、重复批次、计量端和额度 | 额度倍率作用于 quotaBytes，不能乘到实时 Mbps。历史综合取 traffic_stats 或对应桶，协议历史不再扣减。FXP 未确认内存批次见 Q10 |
| 存储与任务 | `server/dbRuntime.ts:141–175,680–685,759–844`，SQLite WAL、单连接排队和 BEGIN IMMEDIATE，MySQL / PostgreSQL 独立事务连接。`scheduledTask.ts:5–47` 阻止同任务重叠 | 不同任务仍能争用同一 SQLite 队列。清理与批写实测见 Q09。`dbSchema.ts:656–666` 有规则时间唯一键和时间索引，`migration.ts:220,759,818,1295` 包含协议历史 |

## 五、验证边界与决策

- [原始证据](evidence/quality-333/README.md)包含检测条件、跳过、失败、复测和环境规格。主控 94 + 66 项通过，全仓 TypeScript 类型检查、两个 Go 模块 vet、恢复夹具通过。FXP 专项 69 项中 67 通过、2 项现有测试在 race 模式失败。新审计探针还独立复现了运行代码中的问题。
- 本次没有全链路 IPv4 认证结论。直转新建、FXP 数据套接字、Agent 管理链接与 HTTPS 目标均有强制点，另有探测和遗留路径未强制，参见 Q03。不能用主机禁用 IPv6 掩盖差异。
- 未证实普遍性泄漏、生产掉速根因、转发吞吐退化或账本重复扣费。没有软路由、同窗双端和运营商计数时，面板规则低带宽既不能证明线路故障，也不能证明数据被漏记。
- 建议人工先判定问题优先级和业务契约，再决定是否授权下一阶段。当前没有启用生产执行、推送版本、改变主分支或开展重构。
