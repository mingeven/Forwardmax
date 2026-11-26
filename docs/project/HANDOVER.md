# 交接

第一阶段工作位于 `feature/phase-01-baseline`。上游基线 v2.3.305、提交 `fad87f16d2e3886a2d4aad7f8af7c9f7176cecad`。项目仍处于实验准备阶段。

- [开发记录](DEVELOPMENT_LOG.md)保存构建、真实测试及限制。
- [架构](ARCHITECTURE.md)、[源码审查](SOURCE_AUDIT.md)、[差异矩阵](FEATURE_MATRIX.md)列出保留和扩展路径。
- [部署](DEPLOYMENT.md)、[测试](TEST_PLAN.md)、[安全](SECURITY.md)说明回环 Compose、固定摘要和验收条件。
- 第二阶段在测试节点授权后开始。先审查当前变更与 CI，确认三台测试 VPS、IPv4、域名、架构、线路和测试业务端口。以后按主控部署与健康/登录、两台 Agent 注册、IPv4 TCP/UDP、持久化及重连、单规则更新、离线续转的顺序验证。记录版本、状态及流量路径后再扩展入口、出口与多跳。
- 端到端 IPv4 约束、长连接排空、质量与配额动态调度及独立规则压力测试仍是待办。普通 TCP 节点故障需要重新连接。原生 arm64 与源码镜像须通过 CI；生产迁移还需 72 小时测试及用户批准。
