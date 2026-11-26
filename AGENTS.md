# Forwardmax 开发约定

从 [HANDOVER](docs/project/HANDOVER.md) 恢复进度，从 [SOURCE_AUDIT](docs/project/SOURCE_AUDIT.md) 和 [FEATURE_MATRIX](docs/project/FEATURE_MATRIX.md) 判断是否已有实现。云任务使用现有检出目录。保留上游 AGPL-3.0 许可证、版权和第三方声明。

- 分支采用 `main`（稳定）、`develop`（集成）、`feature/*`、`fix/*` 和 `release/*`。阶段工作独立提交，经审查后合入集成分支。禁止强推或直接合入 main。
- 面板使用 Node.js 22、pnpm 10.28.1 和冻结锁文件。Agent 与 FXP 使用 Go 1.24，构建和验证命令见 [TEST_PLAN](docs/project/TEST_PLAN.md)。提交前记录实际通过、失败、跳过和受限的检查。
- 将 IPv4 出站、已有连接保护、规则级变更隔离以及主控离线续转列为数据面验收门槛。只在授权的独立环境注入故障。保持开发面板自动登录模式仅监听回环。
- 生产部署、NY 面板、生产端口、防火墙和宿主机全局网络配置须获明确授权。凭据保留在环境设置或部署端的受限文件。优先复用现有运行时、插件和部署工具。
