# 验证记录

2026-11-26，任务分支 `feature/phase-01-baseline`。检出目录包含完整面板、Go Agent、FXP、运行时补丁、文档及 CI。Forwardmax 的 HTTPS origin main 与 ForwardX HEAD、最新稳定版本标签 v2.3.305 的解引用结果一致。提交为 `fad87f16d2e3886a2d4aad7f8af7c9f7176cecad`，上游标签对象为 `e92f977011673bfa327b0cda369c597a2ca3aa28`。上游 GitHub Issues API 返回 403，已知问题依据变更日志及回归用例。许可证、版权与第三方声明保留。版本检查输出面板 2.3.305、Agent 2.2.216、FXP 2.2.123、移动端 2.4.22。

| 验证 | 实际结果 |
| --- | --- |
| 工具链 | Debian 13 x86_64，Node.js 22.23.5、pnpm 10.28.1、Go 1.24.13、Docker 29.9.2、Compose 2.40.3 |
| 安装、类型、版本及构建 | 冻结安装、`tsc --noEmit`、版本检查、前后端及文档构建通过。Vite 报部分产物超过 500 kB，前端地图/地球包在较慢接入链路需重点观测 |
| 面板测试 | `pnpm test:server` 含前置测试，三批分别通过 17、88、852，失败与跳过均为 0 |
| 专项测试 | `runtimeFailoverIntegration`、`databaseHealth`、`setupFlow`、`forwardGroupIncrementalSync`、`portEntryRuntime`、`tunnelExitStrategy` 共 48 项通过，失败与跳过均为 0。组内变更、初始化/鉴权、数据库健康和出口策略已覆盖。固定 GOST 回环用例 101 条新连接成功，失效主出口仅被尝试 1 次 |
| Agent 与 FXP | 两个 Go 模块的 `go test ./...` 和 `go vet ./...` 都通过。Agent 使用已校验的 amd64 GOST 运行时。两个模块各自生成 amd64、arm64 静态 ELF，以 `file` 确认架构 |
| 固定运行时 | 用仓库 `scripts/fetch-runtime.sh all` 核对两个架构的二进制、清单及许可文件的 SHA-256。amd64 实际输出 `3.2.6-forwardx.2 (go1.26.4 linux/amd64)`。arm64 已校验 ELF 和 OCI manifest，等待原生执行 |
| Compose | 基础及实验组合配置解析通过，端口只映射到 IPv4 回环。按摘要运行上游镜像，健康接口正确返回未配置态，重建容器后读取测试 SQLite 行成功，容器内运行时版本正常。测试数据在独立卷，已清理 |
| 源码容器构建 | amd64 构建到 Dockerfile 的 Alpine 软件安装时，`dl-cdn.alpinelinux.org` 的 main/community 索引返回 HTTP 403。保留签名和 TLS 验证。新增双架构原生 CI 作为外部验收入口 |
| 环境纠正 | `/usr/bin/go` 并非 Go 编译器。改用经官方 SHA-256 校验的 Go 1.24.13。Node 依赖原生模块使用工作区可写缓存。GHCR 无前缀版本 tag 返回 manifest unknown，改为实际 `v2.3.305` 后核对并用摘要运行 |

上述 48 项专项包含部分服务端套件用例，计数分开列示。MySQL、PostgreSQL 升级矩阵、特权 Linux 网络命名空间、arm64 原生运行和真实 VPS 故障演练本次未执行。Cloud 下载限制与应用行为分别记录。
