# Phase 04 验收

正式基线为 [v2.3.314](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.314)，继承其四节点实测和 60 分钟资源标准。候选 v2.3.315 的发布任务需要两架构原生构建、Linux 兼容性和完整隔离工件通过后才生成测试版。

本地回归覆盖证据有效性、指标缺失、路径 IPv4 和成员校验、共享上游预留、并发请求超额、保留现有连接、回放以及防抖。回环和单元测试见仓库测试代码。

隔离 CI 复用 [Phase 03.1 验收](MONITORING_ACCEPTANCE.md) 的 120 条双协议规则、24 路同一 TCP 连接及实际 2 核、1 GiB、无 swap 的共享 cgroup。影子策略通过既有 Agent 探测为双协议 FXP 规则的 TCP 新连接作出建议。长跑中检查主控重启、Agent 控制网离线、影子配置错误与恢复，比较前后的路由配置指纹。产物包含 cgroup、SQLite、各节点 Agent 控制接口和源镜像身份。当前完整 CI 结果以工作流实测为准。
