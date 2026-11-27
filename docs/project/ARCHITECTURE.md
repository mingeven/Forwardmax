# 架构与监控设计

| 层 | 代码入口 | 责任 |
| --- | --- | --- |
| 前端 | `client/src`、`vite.config.ts` | React、Vite、tRPC 客户端、中文界面 |
| 控制面 | `server/index.ts`、`server/routers`、`server/agent*` | Express、tRPC、规则及隧道期望状态、认证、注册、事件与调度 |
| 持久化 | `drizzle`、`server/db.ts`、`server/repositories` | SQLite、MySQL、PostgreSQL 的配置、流量、权限和历史指标 |
| 数据面 | `agent`、`forwardx-fxp`、`scripts/runtime-patches` | Go Agent 管理 GOST 派生运行时、FXP、WireGuard 及本地转发 |
| 扩展 | `plugins`、`server/pluginPanelApi.ts`、`agent/plugin_tasks.go` | 面板操作白名单、插件任务与状态 |

监控设计按全局、主机、规则、客户或直播间四层聚合。活动视图目标刷新 1–3 秒。主机指标取网卡或 Agent 显式上报，规则指标取运行时计数器，并标注引擎、方向、统计端和收集时间。先计算计数器增量，再以实际间隔换算 Mbps。计数器重置生成缺口。缺少精确规则数据时展示缺失状态。

业务聚合为规则确定唯一计量边界，以规则、计量节点和时间窗去重。链路各跳字节仅用于诊断。记录连接数、失败率、重传率、延迟、丢包、抖动、容量、累计量和剩余配额。24 小时细粒度视图保留热点数据，7 天按分钟、30 天按小时聚合。均值用加权累计，P50/P95 使用可合并直方图，随聚合保存峰值、样本数和覆盖率。存储预算与采样精度在第三阶段压测后确定。

调度设计优先约束硬配额、维护状态和手动固定，再按带宽余量、TCP 成功率、重传、延迟、抖动和丢包排序新连接。滑动窗口、连续异常与恢复门槛、冷却、切换预算和人工开关均须有可观测判定记录。既有 TCP 会话持续使用原路径，主动下线应先停分配再排空。

## 实时监控扩展

[监控架构](MONITORING_ARCHITECTURE.md) 描述从 Agent 批量采样到后台局部读取的链路。业务计量与接口速率独立。旧计费统计和探测可作长期历史与诊断来源。
