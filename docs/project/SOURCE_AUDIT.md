# 源码审查

基线为 ForwardX v2.3.305。最近版本记录显示 v2.3.303 修复组内无关规则重写、GOST 控制接口时序及限速恢复，v2.3.304 修复主入口迁移并限制 Nginx 安装副作用，v2.3.305 加入单入口单出口反向隧道并调整计费口径。已知历史问题见 CHANGELOG 的 #25 和 #26；当前开放问题完整性尚未核实。以下是源码结论，执行记录见 [DEVELOPMENT_LOG](DEVELOPMENT_LOG.md)。

| 问题 | 结论及源码依据 |
| --- | --- |
| A 通信及认证 | Agent 由 `agent/main.go` 的 `heartbeat`、`postHeartbeat` 发起请求，并消费 `server/agentEvents.ts` 的 SSE 通知。注册与发现见 `server/agentDiscovery.ts`、`agentInstallation.ts`。认证见 `agentAuth.ts` 与 `agentCrypto.ts` 的 `verifyAgentAuthProofDetails`、`encryptPayload`，使用节点 Token 派生密钥、请求签名、挑战和重放检测。部署仍须校验 HTTPS。 |
| B 进程管理 | `agent/actions.go` 执行动作，`agent/managed_configs.go` 管理配置事务，`agent/main.go` 协调同步和运行时就绪。GOST 控制 API 与 FXP 增量更新用于限定适用场景，实际进程及监听归属须逐个引擎验证。 |
| C 引擎 | GOST TCP/UDP、GOST TLS、ForwardX FXP V1/V3 和 ForwardX V2 WireGuard。入口见 `server/forwardXTransport.ts`、`gostTunnelProtocol.ts`、`forwardXWireGuard.ts` 及 `agent/wireguard_runtime.go`。反向模式的单入口单出口限制见 `server/reverseGostTunnel.ts`、`reverseTunnel.test.ts`。控制面配置原子性不代表 TCP 会话可搬迁。 |
| D 入口 | `server/services/forwardGroupService.ts` 和 `forwardGroupDdns.ts` 负责成员及 DNS 更新。端口入口群组另有模板/子规则及运行时状态，见 `portEntryRuntime.ts:summarizePortEntryRuntime` 与 `portEntryGroup.test.ts`。因此存在多入口承载和 DNS 级容灾，DNS 路径受 TTL 和客户端缓存影响，无法保证每条新连接实时均衡。 |
| E 出口 | `server/tunnelExitStrategy.ts:planExitGroupTunnelEndpoints` 根据启用成员构建候选；`tunnelRuntimePlan.ts` 和 `forwardx-fxp/main.go` 负责下发及运行时选择。 |
| F 算法 | `tunnelExitStrategy.ts:forwardXExitStrategy/gostExitSelector` 可见轮询、随机、IP 哈希以及按顺序回退映射，支持方式随引擎而异。按源 IP 哈希会受 NAT 聚合影响。 |
| G 故障 | `agent/forward_group_health.go`、`server/forwardGroupHealthRecheck.ts`、`forwardGroupService.ts` 处理活动与探测新鲜度、组重检与出口回退。`runtimeFailoverIntegration.test.ts` 覆盖固定 GOST 运行时的本地路径。 |
| H 会话及排空 | FXP 每条连接的处理见 `forwardx-fxp/main.go:acceptEntryTCP`。已有连接通常保持原 socket；哈希只约束新连接选择。跨引擎维护排空和切换节流尚无验收证据。节点宕机后由客户端重连。 |
| I 主机 Mbps | `agent/metrics.go` 收集指标，`server/hostNetworkLive.ts` 缓存实时样本，`agentEvents.ts:markHostMetricsWatching` 启用活动观察。主机 Mbps 受网卡统计口径和样本时效影响。 |
| J 规则 Mbps | `agent/gost_traffic.go`、`forwardx-fxp/traffic_counter.go` 和 `server/routers/rules.traffic.ts` 提供规则计数与查询。跨引擎、跨方向统一 1–3 秒刷新需验证。 |
| K 计量历史 | `agent/metrics.go`、`agent/main.go:requestMetricsHeartbeat` 及 `server/agentHeartbeatRoute.ts` 表明采样与心跳按活动和负载分路，不能用一个固定刷新周期描述。规则流量上报的活动/常态窗口由 `activeTrafficReportEvery`（10 秒）和 `steadyTrafficReportEvery`（30 秒）控制，与页面刷新目标分开。计数缓冲、写入与保留见 `agent/counting_state.go`、`metricsRepository.ts`、`historyRetention.ts`。v2.3.305 的单向（上下行）为规则收发合计，双向为两倍；多跳与服务商计费需单独对账。 |
| L 动态调度 | `hostTrafficPolicyRuntime.ts`、`hostTrafficShutdown.ts` 提供主机额度控制；`tunnelExitStrategy.ts` 负责出口选择。未发现综合带宽余量、配额、重传与质量信号的连接级调度。 |
| M 单规则 | `forwardGroupIncrementalSync.test.ts`、`agent/gost_additive_sync.go:tryGostAdditiveSync`、`agent/fxp_additive_sync.go:runningFXPCanApplyIncrementally` 覆盖可增量变更。共享监听、端口冲突及非增量变更可能替换进程，需要以无关长连接实测。优先补齐差分及回滚观测，避免统一重启。 |
| N 主控离线 | 数据面本地运行，配置落盘见 `agent/runtime_persistence.go`。离线不会自动证明所有规则和动态依赖都能续转，需断开控制连接并测试已有及新会话。 |
| O 重启恢复 | `runtime_persistence.go:writePersistentJSON/loadPersistedFXPSpecs/loadPersistedWireGuardSpecs/loadPersistedFailovers` 和 `managed_configs.go` 提供恢复入口。需离线重启、确认版本及运行状态后再接管。 |
| P IPv4 | `tunnelAddressSelection.ts` 按配置选主机/私网地址。FXP 有 `net.ListenUDP("udp", …)`、`net.DialUDP("udp", …)`，Agent 探测用 `LookupIPAddr`，PROXY 协议处理 IPv6；IPv4 监听不足以约束出口。逐段核查见 [SECURITY](SECURITY.md)。 |
| Q 插件范围 | `server/pluginPanelApi.ts:getPluginPanelOperationCapabilities` 和 `agent/plugin_tasks.go` 可实现授权范围内的诊断、独立指标和运维。 |
| R 核心范围 | IPv4 拨号约束、排空、规则隔离、调度、指标归属和持久化契约涉及核心。单独标注兼容旧 Agent 的行为。 |
| S 升级 | `agent/upgrade.go`、`server/agentUpgradeRollout.ts` 与 `scripts/build-agent-release.sh`。版本笔记明确 GOST TLS 反向和检测功能需要新 Agent。升级前验证混合版本和回退，保留匹配的面板、Agent、FXP 和运行时。 |
| T 风险 | 权限、构建、凭据和性能边界见 [SECURITY](SECURITY.md)。此阶段审查关键路径，安全问题依证据分级。 |

面板权限与会话入口为 `server/_core/context.ts`、`server/routers/auth.ts`。SQLite 初始化、数据库健康、迁移和恢复入口为 `server/db.ts`、`databaseHealthRoutes.ts`、`legacyMigration.ts` 和 `seamlessMigrationImport.ts`。部署由 Dockerfile、docker-compose.yml、`scripts/install-*.sh` 及 `.github/workflows` 管理。现有 CI 包括 PostgreSQL 与 MySQL 升级矩阵、面板检查、固定运行时和 Linux 命名空间测试。
