# Forwardmax 系统兼容性

支持目标按角色列出。以下组合同属 Linux amd64（x86_64）和 arm64（aarch64）。实际可部署状态还取决于宿主补丁、内核、虚拟化、容器配置和可用网络权限。

| 发行版 | 主控目标 | Agent 与 GOST/FXP 目标 | 宿主维护提示 |
| --- | --- | --- | --- |
| Ubuntu 20.04 LTS | 满足 Docker / Compose 等技术检查时可用于测试 | 优先保障 | 标准维护已结束，生产前核实实际 Ubuntu Pro/ESM 覆盖 |
| Ubuntu 22.04 LTS | 首选 | 主要验收系统 | 保持标准安全更新 |
| Ubuntu 24.04 LTS | 常规目标 | 主要验收系统 | 保持标准安全更新 |
| Debian 11 | 满足 Docker / Compose 等技术检查时可用于测试 | 扩展目标 | Debian 免费 LTS 已结束，生产前核实实际延长维护覆盖 |
| Debian 12 | 扩展目标 | 扩展目标 | Debian LTS，核对所需包的维护覆盖 |
| Debian 13 | 扩展目标 | 扩展目标 | 保持 Debian 安全更新 |

维护日期和已覆盖软件包以发行版公告为准。[Ubuntu 生命周期](https://ubuntu.com/about/release-cycle) · [Debian LTS](https://wiki.debian.org/LTS)

## 最低运行依赖

- 主控使用 IPv4、systemd、Linux 5.4 或更新版本及本地 rootful Docker。技术最低版本为 Docker Engine 24 和 Compose 2.20。采用仍获安全维护的 Docker/Compose 和系统包，按已验证的多架构镜像摘要拉取。Ubuntu 20.04 和 Debian 11 显示维护风险提示，测试安装可用 `--accept-test-risk` 显式确认知情。独立主控优先选 Ubuntu 22.04/24.04，原节点可以继续承担 Agent。
- Agent、FXP 和固定 Go GOST 运行时使用静态 Linux 工件。amd64 最低 Go 架构等级为 `GOAMD64=v1`，arm64 为 `GOARM64=v8.0`。核心二进制无需宿主 glibc、Python、Node.js 或 Docker。安装需要受信 HTTPS 和进程管理，网络探测、计数及特定引擎功能另需与该功能匹配的内核、工具和权限。第三方引擎单独核对动态链接库及许可证。
- 宿主保持其原有软件源，并核对软件包候选与安全维护。现场验证需要业务 TCP/UDP 监听、各跳 IPv4 路由和可控目标。宿主全局 IPv6 或防火墙策略由运维方管理。
- 面板兼容状态表示版本和上报信息的判断。维护保障与补丁覆盖以节点实际配置为准。旧 Agent 缺失的字段按未知处理。运行时清单、系统维护和升级状态均需核对现场配置。

## 验证等级与限制

容器矩阵用目标发行版的用户态在原生架构 runner 上执行。容器共享宿主内核。原生宿主验收另测 systemd、Docker 管理、内核权限和启动恢复。真实 VPS 验收另测公网证书、跨机 IPv4 TCP/UDP、带宽/计数、长连接、中断恢复、混合版本和升级回滚。

第二阶段基线的两架构原生容器镜像构建以及 SQLite、Agent/FXP/GOST 和健康检查已通过。支持目标中的 Ubuntu 20.04/22.04/24.04、Debian 11/12/13 与两种架构的真实 VPS 组合待测，按 [验收清单](PHASE_02_ACCEPTANCE.md) 更新。[基线 GitHub Actions](https://github.com/mingeven/Forwardmax/actions/runs/45904836206)

## 当前验证记录

| 系统 | amd64 用户态容器 | arm64 用户态容器 | 原生宿主 / 真实 VPS |
| --- | --- | --- | --- |
| Ubuntu 20.04 | 通过 | 通过 | 原生宿主及 VPS 待测 |
| Ubuntu 22.04 | 通过 | 通过 | GitHub 原生 amd64 宿主只读预检通过，完整安装和 VPS 待测 |
| Ubuntu 24.04 | 通过 | 通过 | GitHub 原生架构镜像构建和容器启动已通过，完整安装和 VPS 待测 |
| Debian 11 | 通过 | 通过 | 原生宿主及 VPS 待测 |
| Debian 12 | 通过 | 通过 | 原生宿主及 VPS 待测 |
| Debian 13 | 通过 | 通过 | 云端预检正确识别非 systemd 与 rootless 环境并阻止安装，VPS 待测 |

六套本地 amd64 容器各执行 15 项必跑的 Go 测试。每套覆盖 12 条 GOST/FXP 的 TCP/UDP 回环路径，并核对速率、计数、已建立连接、状态保存和协议协商。GitHub Actions 在匹配架构的 runner 上通过全部 12 个用户态容器组合，同一轮也通过原生 Ubuntu 22.04 amd64 宿主只读预检。候选代码提交为 `c4a7eb49f3d8c4b1f0445f6f71f1e92dd5b72ae8`。真实混合版本配对及机器重启待实测。[Linux 兼容性运行 #45932910707](https://github.com/mingeven/Forwardmax/actions/runs/45932910707) · [主控原生镜像构建 #45932910652](https://github.com/mingeven/Forwardmax/actions/runs/45932910652)

主机列表的更多操作中提供“主机兼容性”。使用新主控和新 Agent 工件时，可查看上报的操作系统、架构、内核、Agent 和 GOST/FXP 版本，以及维护和升级提示。旧 Agent 或运行时没有对应字段时，面板保留原有信息并标记缺失项。

规则级 TCP 质量还依赖目标内核提供 TCP_INFO 和可用的 socket 归属证据。Guard 读取自己持有的 socket。GOST、FXP 读取 INET_DIAG，内核缺失时相应质量字段留空。转发统计、终端故障和旧规则行为分别验收。[专项监控测试](MONITORING_ACCEPTANCE.md#第三阶段专项补强)
