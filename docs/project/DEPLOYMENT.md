# 第二阶段隔离部署

首轮优先使用 Ubuntu 22.04 LTS 的独立主控、入口 B 和出口 C。Ubuntu 24.04 同为常规主控目标，Debian 12/13 为扩展目标。Ubuntu 20.04 优先用于 Agent。Ubuntu 20.04 和 Debian 11 主控采用条件兼容政策，详见[系统兼容性](COMPATIBILITY.md)。主控建议 2 核 4 GiB。准备主控域名、DNS A 记录、主控公网 IPv4 和 VPS 网卡上的绑定 IPv4（云厂商做 NAT 时两者可不同）。管理员首次访问需要一个可识别的公网来源 IPv4。域名直接指向主控，使用 DNS-only 记录且无 AAAA。确认 TCP 80/443 对证书签发及访问可用，入口和出口仅放行此次测试所需的链路端口。云安全组由获授权的一方配置。

## 一键安装与初始化

在选定的第二阶段版本检出中先执行只读预检，替换示例值：

```bash
bash scripts/install-forwardmax-lab.sh preflight panel.example.com 192.0.2.10 198.51.100.20
```

预检会记录系统、架构、内核、libc、Docker、Compose、网络与软件包状态。Ubuntu 20.04 或 Debian 11 已满足系统和现有 Docker 的安全维护条件时，通过环境变量 `FORWARDMAX_LEGACY_MAINTENANCE=1` 确认。分别在预检和安装时传入该变量，安装时使用 `sudo env FORWARDMAX_LEGACY_MAINTENANCE=1 bash …`。如果当前 APT 源没有满足要求的组件，使用既有运维渠道安排依赖，或把主控放在 Ubuntu 22.04/24.04。

预检通过后在授权主控运行安装命令：

```bash
sudo bash scripts/install-forwardmax-lab.sh install panel.example.com 192.0.2.10 198.51.100.20
```

脚本使用独立的 Docker Compose 实例和持久存储。面板后端在独立容器网络，宿主仅发布 IPv4 的 HTTPS 反代及证书验证所需端口。默认镜像是**上游 ForwardX v2.3.305**，固定多架构摘要如下：

```text
ghcr.io/poouo/forwardx@sha256:1502c87b102ab7dffbe80db62e4fa4b4a806b6e37ae7da6418d550ed0adb0622
```

用授权来源打开 `https://panel.example.com`，在网页向导选择 SQLite，保留默认路径 `/data/forwardx.db`，再通过向导设置唯一管理员密码。如向导要求重启服务，运行 `sudo bash scripts/install-forwardmax-lab.sh restart`。确认健康、重新登录并验证 HTTPS。如需允许其他来源访问或接入测试节点，执行 `sudo bash scripts/install-forwardmax-lab.sh open`。该命令在确认 SQLite 与管理员均已初始化后开放 IPv4 HTTPS 入口。安装过程中的来源限制用于保护首次初始化。

## 维护与恢复

在同一版本的检出目录中运行以下操作。备份包含面板数据目录（SQLite、面板配置及会话密钥）和当前镜像摘要，附 SHA-256 校验。另行保管实验配置文件、Caddy TLS 卷和离机备份。凭据材料只保存在管理员可读的位置。

```bash
sudo bash scripts/install-forwardmax-lab.sh status
sudo bash scripts/install-forwardmax-lab.sh logs
sudo bash scripts/install-forwardmax-lab.sh backup
sudo bash scripts/install-forwardmax-lab.sh upgrade IMAGE@sha256:REVIEWED_DIGEST
sudo bash scripts/install-forwardmax-lab.sh rollback BACKUP_ID
sudo bash scripts/install-forwardmax-lab.sh uninstall
```

首次安装也可在三个参数后追加 `IMAGE@sha256:REVIEWED_DIGEST`，以使用已通过验收的自定义镜像。现有实验实例通过 `upgrade` 更换镜像。记录升级前备份、源摘要、目标摘要和应用版本。回滚恢复关联数据及镜像，随后重新验证 HTTPS、健康、登录、规则和两台 Agent 重连。回滚后保留首次初始化的来源限制，核验后执行 `open` 恢复测试访问。卸载停用实验服务并保留数据。脚本的适用范围是实验实例，生产及现有业务服务继续按既有运维流程管理。

## 自定义镜像与验证

GitHub Actions 启用时，第二阶段分支推送触发 amd64/arm64 原生构建。两架构验收涵盖 SQLite、Agent/FXP 可执行文件、内含校验和、运行时版本和面板启动。仓库允许手动发布后，使用工作流 `Forwardmax native container build` 明确选择 `publish=true` 并确认完整源提交 SHA。发布任务从两个已验收工件生成并验证 OCI 索引，输出 `ghcr.io/mingeven/forwardmax@sha256:…`。将该摘要与发布工作流源提交共同写入验收记录。如果 Actions 尚无原生验收结果，继续以上游固定摘要验收原版功能。

## B/C 节点接入

主控 HTTPS 和管理员登录通过后，在面板为 B、C 分别生成节点安装命令，核对命令中的主控域名、节点用途和版本。通过安全渠道在授权的节点执行。Agent 发起到主控的 HTTPS 控制连接。业务 TCP/UDP 监听及隧道端口根据单次测试配置记录。先核对 systemd 单元、在线状态和速率，再按[第二阶段验收清单](PHASE_02_ACCEPTANCE.md)执行有限负载和规则测试。日志采用 `journalctl -u <确认的Agent单元> --since <起始时间>`，提交前脱敏。

原版部署、备份及节点说明见 [Docker 指南](../guide/deploy-docker.md)、[升级备份](../guide/upgrade-backup.md) 和 [Agent 指南](../guide/agent.md)。
