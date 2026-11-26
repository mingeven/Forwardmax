# 功能差异矩阵

状态使用所列完整名称。证据列中的“源码”表示代码审查，“专项”见执行记录，第二阶段云端验证已补充，VPS 项仍待端到端验证。优先级按用户需求标注。

| 优先级与功能 | 状态 | 涉及模块、依据与实测 | 开发方式及风险 |
| --- | --- | --- | --- |
| P0 多服务器 | 已实现但尚未验证 | `routers/hosts.ts`、主机仓储，源码 | 复用，规模测试 |
| P0 Agent 注册及安全通信 | 已实现但需要优化 | `agentDiscovery.ts`、`agentCrypto.ts`，服务端协议测试 | 复用，验证真实证书及轮换 |
| P0 TCP/UDP | 已实现但尚未验证 | FXP、GOST，六种路径的 TCP/UDP 回环共 12 项通过，真实链路待验 | 复用，逐引擎验证 UDP |
| P0 多级链式 | 已实现但尚未验证 | `tunnelRuntimePlan.ts`、隧道路由，多跳规划及本地运行时通过，真实跨机待验 | 复用，验证多跳计量 |
| P0 入口池 | 已实现但需要优化 | `portEntryRuntime.ts`，专项通过 | 复用，扩展策略 |
| P0 出口池 | 已实现但需要优化 | `tunnelExitStrategy.ts`，专项通过 | 复用，动态权重待补 |
| P0 入口均衡及容灾 | 已实现但需要优化 | `forwardGroupDdns.ts`，源码 | 验证 TTL、缓存及新连接分布 |
| P0 出口均衡及容灾 | 已实现但需要优化 | `gostExitSelector`、固定运行时专项 | 复用，验收长连接 |
| P0 主机实时 Mbps | 已实现但需要优化 | `hostNetworkLive.ts`，服务端测试 | 校准采样、计量口径 |
| P0 规则实时 Mbps | 已实现但需要优化 | `rules.traffic.ts`、FXP/GOST 计数器 | 统一更新和缺失标记 |
| P0 主机带宽容量 | 尚未实现 | 主机仓储与路由未见可调度的容量字段 | 增加可审计的额定容量和保留余量 |
| P0 主机流量配额 | 已实现但需要优化 | `hostTrafficPolicy.ts`，服务端测试 | 复用策略，服务商对账 |
| P0 配额不足降权 | 尚未实现 | `tunnelExitStrategy.ts` 未见与余量综合选择 | 核心新连接策略，防波动 |
| P0 耗尽停止分配及策略 | 已实现但需要优化 | `hostTrafficShutdown.ts`、Agent 同名模块，源码 | 增加排空与按策略处置 |
| P0 独立更新 | 已实现但需要优化 | GOST/FXP 增量同步，组专项通过 | 检查替换路径与无关连接 |
| P0 版本和自动回滚 | 已实现但需要优化 | `managed_configs.go`、FXP 转换恢复，源码 | 补全跨组件配置版本与审计 |
| P0 主控离线 | 已实现但尚未验证 | `runtime_persistence.go`，源码 | 测试离线及重启 |
| P0 IPv4 Only | 存在明显风险 | FXP 通用拨号、Agent 双栈探测，源码 | 核心地址族约束和抓包 |
| P0 中文后台 | 已实现且通过验证 | `client/src`，构建和开发首页 | 保留 UI |
| P0 部署升级备份回滚 | 已实现但需要优化 | `scripts/forwardx-manage.sh`、Compose，云端部署、管理后台初始化、摘要切换及备份回滚已通过，真实 VPS 待验 | 固定镜像并演练数据回滚 |
| P1 TCP 质量 | 已实现但需要优化 | `agent/metrics.go`、TCP 探测 | 增加实际连接遥测 |
| P1 延迟抖动丢包重传 | 已实现但需要优化 | `agent/metrics.go`、`latencyHistoryRepository.ts` | 补齐重传及规则/线路归属 |
| P1 P50/P95 | 已实现但需要优化 | `latencySeries.test.ts`，延迟历史 | 补齐带宽及质量聚合 |
| P1 线路质量调度 | 已实现但需要优化 | `forwardGroupHealthRecheck.ts`，新鲜度和故障检测 | 多信号滑窗 |
| P1 可用带宽动态权重 | 尚未实现 | 出口选择与带宽指标分离 | 连接级权重 |
| P1 剩余流量调度 | 尚未实现 | 配额控制与出站算法分离 | 可配阈值及恢复 |
| P1 故障隔离 | 已实现但需要优化 | `forwardGroupService.ts`、GOST 专项 | 验证不同引擎 |
| P1 恢复健康验证 | 已实现但需要优化 | `forwardGroupHealthRecheck.ts`、组成员探测 | 加连续健康与预算 |
| P1 自动诊断自愈 | 已实现但需要优化 | `agentRuntimeRecovery.ts`、Agent 回滚，服务端测试 | 事件关联、速率限制 |
| P1 Telegram/Webhook | 已实现但需要优化 | `notifications.ts`、`telegramBot.ts`，服务端测试覆盖部分路径 | 验证通用 Webhook 投递和重试 |
| P1 可视化拓扑 | 已实现但需要优化 | `probeTopology.ts`、隧道运营视图 | 联通规则和链路诊断 |
| P1 历史带宽及质量 | 已实现但需要优化 | 指标、延迟仓储，服务端测试 | 分层保留和分位 |
| P1 审计和事件时间线 | 已实现但需要优化 | `configAudit.test.ts`、运营仓储 | 关联变更和故障 |
| P1 分层故障定位 | 已实现但需要优化 | `portEntryDiagnostics.test.ts`、链路测速 | 统一层级标识 |
| P2 客户后台 | 已实现但需要优化 | 用户、订阅及权限模块 | 复用，梳理租户边界 |
| P2 客户与直播间分组 | 尚未实现 | 已有规则分组及用户 | 增加业务实体 |
| P2 客户流量及带宽 | 已实现但需要优化 | 套餐、计费、规则限速模块 | 建立租户共享配额 |
| P2 采购成本 | 已实现但尚未验证 | `hostRenewalCost.test.ts`、主机续费价格 | 复用，定义账期 |
| P2 单线路成本 | 尚未实现 | 有主机费用与转发链路，未见关联归集 | 增加成本分摊 |
| P2 客户费用 | 已实现但需要优化 | 账单仓储、支付路由 | 加客户归属成本 |
| P2 RBAC/多租户 | 已实现但需要优化 | `permissionRepository.ts`、规则授权测试 | 强制租户级隔离 |
| P2 开放 API | 已实现但需要优化 | tRPC、`mcpRoutes.ts`、`mcpTokens.ts` | 定义版本化集成契约 |
