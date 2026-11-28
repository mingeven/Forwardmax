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

## 第二阶段云端验证（2026-11-26 至 27）

任务分支 `feature/phase-02-lab` 继承远端第一阶段提交 `fb399e3267759e89309c9ff635588585bcd1e502`。建立分支时工作区干净。公开 GitHub Actions 页面无可见的第一阶段运行记录，API 查询返回 HTTP 403。

| 验证 | 实际结果 |
| --- | --- |
| 控制面与规划 | 42 项通过，0 失败、0 跳过。覆盖数据库健康、初始化、流量配额、实时主机样本、规则增量同步、链路规划及固定 GOST 回环容灾 |
| 数据面本地集成 | 真实 GOST/FXP 可执行文件消费面板生成的回环配置。GOST TCP/TLS/mTLS/WSS 和 FXP V1/V3 的 TCP、UDP 共 12 项通过。仅云端回环，未测物理链路、规定速率或线上 IPv4 出站 |
| 上游镜像实验 | 固定上游摘要在独立容器与卷中完成 SQLite 初始化、管理员创建、会话登录、重启和重新登录。验证后清理实验容器与卷 |
| 源码 amd64 镜像 | 固定摘要的 Debian Bookworm 基础镜像替换 Alpine。Cloud 构建使用 BuildKit 挂载受信 CA bundle，保留 TLS 与 APT 签名校验。完整构建成功。镜像内 SQLite、Agent/FXP、GOST、内含文件校验和、网页首页、登录及重建后重新登录均通过。未对外发布 |
| CI 与 Compose | actionlint、Bash 语法和 Compose 渲染通过。验证面板私网、仅发布指定 IPv4 的 TCP 80/443、禁用实验桥接 IPv6 |
| 安装生命周期 | 云端隔离 Compose 使用临时可信 CA 与回环高端口。伪造转发头和初始化前开放请求被拒，SQLite 初始化、登录、开放、重复安装、备份、同版摘要切换、回滚及保留数据卸载通过。显式绕过托管出站代理的面板内部路由。真实 Ubuntu 前置检查与公网 ACME 待 VPS 验证 |
| 文档 | VitePress 构建通过，项目内链接可解析 |
| 真实 VPS | 等待明确授权和测试参数。未出具真实地址、在线节点、生产链路指标或端到端 IPv4 结论 |

GitHub Actions 首轮构建失败。补齐 runner 架构识别和日志后，第二轮暴露了 Node slim 缺少系统 CA bundle 的问题。Dockerfile 从已有的固定 Go 基础镜像引入受信 CA，再通过经 TLS 及签名验证的 Debian 源安装证书包。提交 `ca75073fb0e267362d30892c6530191f7c49d9c4` 的 amd64、arm64 原生构建、SQLite、Agent/FXP/GOST 和面板健康检查均通过。[GitHub Actions #45904576152](https://github.com/mingeven/Forwardmax/actions/runs/45904576152)

VPS 验收状态和测量方法见 [PHASE_02_ACCEPTANCE](PHASE_02_ACCEPTANCE.md)。

## 第二阶段补充兼容性验证（2026-11-27）

- 以 Go 1.24.13 重建 Agent 与 FXP，核对固定 GOST 运行时。六个 Linux 工件的 SHA-256、静态 ELF 和架构元数据通过。amd64 工件为 v1，arm64 工件为 v8.0。
- 958 项服务端及前置测试通过，0 失败、0 跳过。35 项安装、升级与兼容信息专项通过。Go 模块测试、`go vet`、TypeScript 检查及面板和文档构建通过。
- 在 Ubuntu 20.04/22.04/24.04 和 Debian 11/12/13 的 amd64 容器内，Agent、FXP 与 GOST 均通过。每套跑 15 项必跑测试，包含 12 条真实 IPv4 TCP/UDP 转发路径及状态/协议回归。
- GitHub 的 12 套 amd64/arm64 用户态容器矩阵及原生 Ubuntu 22.04 amd64 只读预检均通过。主控 amd64/arm64 原生镜像构建与容器启动通过。
- 真实 VPS、公网 IPv4 全路径、systemd 宿主重启、跨发行版混合版本及长链路带宽验收待授权。[兼容性矩阵](COMPATIBILITY.md)

## 多项目共存部署验证（2026-11-27）

- 独立模式保留 IPv4 的 TCP 80/443。共享模式通过既有反代接入，仅绑定可配置的 IPv4 回环端口。专用 Caddy/Nginx 站点文件保存在 Forwardmax 私有目录，由代理管理员校验和应用。
- 本地验证了两套独立 Compose 项目同时启动。移除一套后，另一套的容器、网络、卷和数据库健康接口仍正常。Caddy/Nginx 多级域名片段通过语法检查，侧车拒绝缺失或错误令牌、伪造和重复来源、IPv6 请求。首次初始化前仅放行指定管理员 IPv4，开放后仍拒绝 IPv6。
- 隔离安装演练通过了模式和自定义端口写入、多级域名规范化、重复安装、初始化访问保护和保留数据卸载。真实 VPS 的既有站点、IPv4 HTTPS 监听和证书待现场校验。[部署方式](DEPLOYMENT.md)

## 第三阶段监控与发布（2026-11-28）

- 面板 v2.3.311 和 Agent v2.2.220 随自有测试版本发布。源码提交为 `10c921ad88023727870218550797162c7c89fbad`，OCI 索引为 `ghcr.io/mingeven/forwardmax@sha256:067b65cc1e321cced3d02776b4bf638e429454183cbf2e5e78217373bfff51ed`。已校验源码包、发布清单、两架构 SPDX 和维护脚本 SHA-256，并核对两架构镜像的源码标签。[发布与原生构建](https://github.com/mingeven/Forwardmax/actions/runs/46037722849) · [测试资产](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.311)
- 原生 AMD64/ARM64 构建通过，覆盖 SQLite、Agent 注册及真实 GOST 监控。Ubuntu 20.04/22.04/24.04、Debian 11/12/13 的双架构用户态测试和 Ubuntu 22.04 原生安装预检通过。[双架构构建](https://github.com/mingeven/Forwardmax/actions/runs/46037722994) · [兼容性矩阵](https://github.com/mingeven/Forwardmax/actions/runs/46037722556)
- 监控、SQLite 升级、权限及语言用例共 36 项通过。文档构建、本地链接检查和备份恢复演练通过。回环测试覆盖真实 TCP、UDP、7→12 Mbps 突增、监控租约到期及 12/24 路长连接。真实 VPS 未执行升级。[验收](MONITORING_ACCEPTANCE.md) · [资源](RESOURCE_BENCHMARK.md) · [升级与回滚](DEPLOYMENT.md#当前测试主控升级)

## 第三阶段监控补强发布（2026-11-28）

- 测试版 v2.3.313 源码提交为 `7d12d687f79c278a031c64b52f5ad7417bfaa309`。Agent 为 v2.2.221，FXP 为 v2.2.124。原生 AMD64、ARM64 构建和 12 项 Linux 容器兼容组合通过。[发布](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.313) · [原生镜像和发布](https://github.com/mingeven/Forwardmax/actions/runs/46043132821) · [兼容性](https://github.com/mingeven/Forwardmax/actions/runs/46043132626)
- 961 项服务端回归及 29 项本地监控、权限、SQLite、部署文档和语言专项通过。结构化迁移关联验证、Agent 和 FXP Go 测试以及文档构建通过。本地内核缺少 INET_DIAG 的两项用例按原因跳过。Guard 的直接 TCP_INFO 和 FXP 四种隧道原生统计通过。[专项验收](MONITORING_ACCEPTANCE.md#第三阶段专项补强)
- v2.3.312 的较大并发试验发现，连续运行的新业务保留了旧流量事件，使后续 24 路同时升速只确认 12 路。v2.3.313 引入稳定后的基线推进，复测确认 24 路。[资源报告](RESOURCE_BENCHMARK.md)
- 后续验收提交使用同一运行时代码，在两架构、实际 2 核与 1 GiB 容器中分别暂停 Agent 与面板，再恢复采集。原 IPv4 TCP 连接保持。[隔离故障注入](https://github.com/mingeven/Forwardmax/actions/runs/46043307014)
- 2 核及 1 GiB 容器内两入口、两出口的 120 条真实回环链路通过 24 路五分钟续跑。MySQL 8.0 与 PostgreSQL 18 两项真实切换核对容量、主播、规则及事件关联。[容量](https://github.com/mingeven/Forwardmax/actions/runs/46043853050) · [跨库](https://github.com/mingeven/Forwardmax/actions/runs/46044865381)
- 补充的资源夹具修正作用域后，两架构重新通过完整单连接测试，保留真实 CPU、内存、SQLite 和控制面恢复工件。核对发布的源码包、两份 SPDX、双架构 Agent 与 FXP 工件 SHA-256，以及 OCI 索引的配置标签。[补充资源](https://github.com/mingeven/Forwardmax/actions/runs/46044865341) · [升级及回滚](DEPLOYMENT.md#当前测试主控升级)

## 2026-11-28 Phase 03.1 最终验收候选

- Guard 将监听和目标拨号限定为 IPv4。最新上报用有效 TCP 套接字追踪实测下一跳并随连接结束移除。兼容现有监控字段和原有数据库。
- 新增隔离 IPv4 测试拓扑、真实 TCP/UDP 负载发生器、独立出口计量、60 分钟 cgroup 验收、netem 分类试验和正式发布门禁。
- 本地 Guard 套接字相关回归、类型检查、版本和英文目录检查通过。静态 Agent 在 AMD64 主机生成 AMD64、ARM64 工件。两项 INET_DIAG 用例因云内核限制跳过。
- 本地 rootless Docker 无可用的 cgroup 驱动，完整隔离验收移至 GitHub Actions。短程诊断验证 120 条规则，双架构原生构建和 Linux 兼容性检查通过。发布状态及待补证据见 [验收记录](MONITORING_ACCEPTANCE.md)。

## 2026-11-28 Phase 03.1 正式发布

- 活动采样直接触发 Agent 上报。GOST 目标变更使用私有 Unix API 替换对应规则的监听，失败时还原此前服务。
- 源码 `c4a78c60384050da01b4bd52a8eaecf5077086f4` 完成全部四节点及发布门禁。正式实测覆盖 120 条规则、2 核和 1 GiB 下 24 路 3,600.62 秒、0 条原连接中断。
- 独立比对 Release 标签、双架构 OCI 标签和 AMD64 实测镜像 ID。发布清单覆盖并校验元数据、源码归档和完整原始记录。[发布与原始工件](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.314)

## 2026-11-28 Phase 04 候选发布

- 从 v2.3.314 和 Phase 03.1 交接文档提交 `ebcb7e7` 创建 `feature/phase-04-smart-balancing`。健康、容量、联合路径、影子后台、稳定性、管理界面和验收各有独立提交。[开发分支](https://github.com/mingeven/Forwardmax/tree/feature/phase-04-smart-balancing)
- 根据隔离原始记录调整试验的协议边界和快速拥塞预警，保留 3 秒预警门限及连续强证据确认条件。PostgreSQL 回归修复整数在线标志和 BIGSERIAL 路径关联。41 项本地相关回归、类型检查、文档站构建和跨库回归通过。[验收过程](SMART_BALANCING_ACCEPTANCE.md)
- v2.3.315 作为 `test` 预发行版本发布。构建与实际四节点验收对应 `8a585b03e70abc45a571a356f7f5950c6dea5baa`。24 条原 TCP 连接持续 3,600.37 秒，零中断。核对两架构 OCI 标签、Git 标签、源码包和原始记录摘要。[Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.315) · [四节点原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315/phase04-acceptance.jsonl)

## 出口智能负载均衡专项

- 开发分支保存固定入口下的 FXP v1 隔离 TCP 执行、按主机组发放独立 Agent 凭据、规则实测出口、监控缓存及有界压缩。实际执行默认关闭。[开发分支](https://github.com/mingeven/Forwardmax/tree/feature/exit-smart-balancing)
- 源码 `c530871ba6ff096c4f80a8c1e46f185c3aa87246` 通过双架构构建、四节点分配与排空以及 60 分钟基线。两次回环恢复验证通过，原执行场景通过五次 Go 竞态检测。待独立测试环境完成 24 小时与监控通信专项后再发版。[验收](EXIT_EXECUTION_ACCEPTANCE.md) · [资源](RESOURCE_BENCHMARK.md#出口专项资源目标)
