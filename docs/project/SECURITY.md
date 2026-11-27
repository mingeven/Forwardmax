# 安全与 IPv4 准入

| 位置 | 已观察行为或风险 | 验收措施 |
| --- | --- | --- |
| 主控与 Agent | HTTP 客户端和 URL 可配置。应用层签名、挑战和重放控制见 `server/agentCrypto.ts` | 用 HTTPS 域名、受信证书和独立节点 Token，验证 A/AAAA 选择及凭据脱敏 |
| Agent 与运行时监听 | 各引擎分别配置。FXP 通用 UDP 监听和解析允许双栈 | 在测试网检查实际监听与入站 TCP/UDP，管理接口保留回环或 Unix socket |
| 隧道与节点通信 | `server/tunnelAddressSelection.ts` 的地址选择依赖配置。FXP/WireGuard/GOST 各有出站和端点解析 | 每跳验证 IPv4 源、目的及重新连接。以 A/AAAA、仅 AAAA 和硬编码 IPv6 做负向测试 |
| DNS 与质量探测 | `agent/metrics.go` 支持多地址；流媒体探测另有 IP family | 分开验证 DNS 查询与套接字选址，探测按同一路径和地址族执行 |
| 最终出站 | `forwardx-fxp/main.go` 使用通用 UDP 拨号。PassWall、Xray、3x-ui 无现网证据 | 分别验证代理 DNS 策略、IPv6 字面量拒绝和最终出口抓包；优先应用或容器级约束 |
| 权限与命令 | 安装及部分插件可能需要高权限。`agent/actions.go` 和 `server/agentActionCommands.ts` 是控制边界 | 隔离 Agent 主机与权限范围，复核动作来源、输入校验、日志和插件清单 |
| 凭据与签名 | `.env`、SQLite 文件被忽略。跟踪的 `android/app/keystore/community-release.p12` 是 CI 明示的社区构建备用材料 | 正式 APK 使用独立私钥。令牌、数据库备份和证书不得进入 Git，审查提交和构建产物 |
| 容量与故障 | 指标写入、SSE 队列和共享监听均会在高并发或重连时承压 | 监测队列深度、事件循环、磁盘、重连速率及已有连接，SQLite 与外部数据库分别压测 |

跟踪文件名清点仅发现 `.env.example` 和公开社区签名材料符合常见凭据路径筛查，历史泄漏与依赖漏洞仍须单独扫描。开发自动登录限定于回环。生产前完成 HTTPS、管理员初始化和备份恢复演练。

## 自主渠道与外联

审计证据见 [授权](LICENSE_AUDIT.md)、[依赖](DEPENDENCY_AUDIT.md) 和 [外联](EXTERNAL_CONNECTIONS.md)。基线镜像、Agent 二进制和运行时分别验证固定摘要、架构和构建来源。面板内校验值以部署镜像和自有 HTTPS 为信任基础。可选第三方组件按功能启用并单独复核。发版前验证独立隔离环境以及备份恢复。

## 第三阶段监控

主控查询和配置限管理员。Agent 采样沿用现有签名与安装身份，观测租约限时有效。面板验证样本类型、上限和顺序，未认证报告无法设定观测状态。样本只含必要接口计数、业务规则标识和本机 TCP 统计。监控与容量配置不包含流量切换操作。
