# Forwardmax 开发约定

从 [HANDOVER](docs/project/HANDOVER.md) 恢复进度，从 [SOURCE_AUDIT](docs/project/SOURCE_AUDIT.md) 和 [FEATURE_MATRIX](docs/project/FEATURE_MATRIX.md) 判断是否已有实现。云任务使用现有检出目录。保留上游 AGPL-3.0 许可证、版权和第三方声明。

- 分支采用 `main`（稳定）、`develop`（集成）、`feature/*`、`fix/*` 和 `release/*`。阶段工作独立提交，经审查后合入集成分支。禁止强推或直接合入 main。
- 面板使用 Node.js 22、pnpm 10.28.1 和冻结锁文件。Agent 与 FXP 使用 Go 1.24，构建和验证命令见 [TEST_PLAN](docs/project/TEST_PLAN.md)。提交前记录实际通过、失败、跳过和受限的检查。
- 将 IPv4 出站、已有连接保护、规则级变更隔离以及主控离线续转列为数据面验收门槛。只在授权的独立环境注入故障。保持开发面板自动登录模式仅监听回环。
- 生产部署、NY 面板、生产端口、防火墙和宿主机全局网络配置须获明确授权。凭据保留在环境设置或部署端的受限文件。优先复用现有运行时、插件和部署工具。
- 系统兼容性是发版验收项。Agent 优先覆盖 Ubuntu 20.04、22.04、24.04 及 amd64、arm64，Debian 11/12/13 为扩展目标。主控优先 Ubuntu 22.04，按 [兼容性](docs/project/COMPATIBILITY.md) 判断其他系统。每次发布验证 Agent/FXP/GOST 工件及真实 TCP/UDP 回归，分别记录容器、原生宿主和授权 VPS 的结果。
- 安装优先复用当前系统组件和已配置的可信源。涉及系统、内核、现有 Docker、软件源、宿主机全局 IPv6、防火墙或其他服务的改动须有明确授权。保留 TLS 和软件包签名验证。发布前复核 Ubuntu 20.04/22.04 节点的转发、已有规则恢复和混合版本协议。
- 核心安装、恢复和发布只使用 Forwardmax 自有渠道与经核对的归档。保留上游署名并记载固定源码身份。新外联在 [外部通信](docs/project/EXTERNAL_CONNECTIONS.md) 登记触发条件、数据范围和关闭方法。
- 发版核对 AMD64/ARM64 工件、摘要、SBOM、源码及隔离运行记录。版本检查默认开启。无人值守升级须经管理员启用和长连接保护验收。
- 监控通过 Agent 认证通道连续采集。页面读取只影响自身刷新。以唯一计量边界校验规则与路径归属，明确指标缺失、过期与覆盖范围。带宽配置和异常检测保留只读调度边界。
