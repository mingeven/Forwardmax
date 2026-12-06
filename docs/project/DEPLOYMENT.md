# 第二阶段隔离部署

自 v2.3.318 起，已初始化的主控为完成认证的节点自动提供接入。旧版段落中的 `open` 继续适用于相应的历史镜像。新版的升级、出口组安装及回滚见 [简化版部署](SIMPLIFIED_OPERATIONS.md)。

首轮优先使用 Ubuntu 22.04 LTS 的独立主控、入口 B 和出口 C。Ubuntu 24.04 同为常规主控目标，Debian 12/13 为扩展目标。Ubuntu 20.04 优先用于 Agent。Ubuntu 20.04 和 Debian 11 满足技术检查时可用于测试主控，详见[系统兼容性](COMPATIBILITY.md)。主控建议 2 核 4 GiB。准备主控域名、DNS A 记录、主控公网 IPv4 和 VPS 网卡上的绑定 IPv4（云厂商做 NAT 时两者可不同）。管理员首次访问需要一个可识别的公网来源 IPv4。域名直接指向主控，使用 DNS-only 记录且无 AAAA。独立模式检查 TCP 80/443 可用，共享模式沿用现有 HTTPS 入口与证书策略。入口和出口仅放行此次测试所需的链路端口。云安全组由获授权的一方配置。

## 独立安装与初始化

在选定的第二阶段版本检出中先执行只读预检，替换示例值：

```bash
bash scripts/install-forwardmax-lab.sh preflight panel.example.com 192.0.2.10 198.51.100.20
```

预检会记录系统、架构、内核、libc、Docker、Compose、网络与软件包状态。Ubuntu 20.04 和 Debian 11 会显示安全维护风险。测试安装可用 `--accept-test-risk` 显式确认知情，Ubuntu Pro/ESM 的启用状态与该参数均不影响技术检查结果。生产部署前核实实际安全更新覆盖。如果当前 APT 源没有满足要求的组件，通过既有运维渠道安排依赖。

1 GB 主机可使用固定镜像做轻量测试。总内存低于 2 GiB 或当前可用内存低于 512 MiB 时显示内存预警。与其他项目共用机器时关注可用内存并控制测试负载。

预检通过后在授权主控运行安装命令：

```bash
sudo bash scripts/install-forwardmax-lab.sh install panel.example.com 192.0.2.10 198.51.100.20 \
  ghcr.io/mingeven/forwardmax@sha256:fb0bb4114f8f8da748d1ebb4da3e8616bd9c00423818a36d916d7f56864be863
```

脚本使用独立的 Docker Compose 实例和持久存储。面板后端在独立容器网络，宿主仅发布 IPv4 的 HTTPS 反代及证书验证所需端口。上例使用 Forwardmax v2.3.307 测试镜像。此前基线使用的上游 ForwardX 固定摘要保留在第二阶段历史记录。

用授权来源打开 `https://panel.example.com`，在网页向导选择 SQLite，保留默认路径 `/data/forwardx.db`，再通过向导设置唯一管理员密码。如向导要求重启服务，运行 `sudo bash scripts/install-forwardmax-lab.sh restart`。确认健康、重新登录并验证 HTTPS。如需允许其他来源访问或接入测试节点，执行 `sudo bash scripts/install-forwardmax-lab.sh open`。该命令在确认 SQLite 与管理员均已初始化后开放 IPv4 HTTPS 入口。安装过程中的来源限制用于保护首次初始化。

## 多项目服务器共享反向代理

已有 Caddy 或 Nginx 时使用共享模式。以下单条命令预备 Forwardmax 和两种反代配置，只绑定自己的 IPv4 回环端口。示例中 `192.0.2.10` 是 VPS 上的 IPv4，`198.51.100.20` 是管理员公网来源。端口省略时使用 9810。

```bash
sudo bash scripts/install-forwardmax-lab.sh install admin.ops.panel.example.com 192.0.2.10 198.51.100.20 \
  ghcr.io/mingeven/forwardmax@sha256:fb0bb4114f8f8da748d1ebb4da3e8616bd9c00423818a36d916d7f56864be863 \
  --mode shared --port 9810 --accept-test-risk
```

可把 `install` 换为 `preflight` 先检查 Docker、Caddy/Nginx 的可见实例以及 TCP 80、443 和指定回环端口。选择未占用的端口。公网域名支持多级标签，国际化域名使用 Punycode。主机名大小写和 DNS 末尾的根点会规范化。

安装后由现有反代管理员选用 `/opt/forwardmax-lab/lab-panel.host.Caddyfile` 或 `/opt/forwardmax-lab/lab-panel.host.nginx.conf`，将它作为一个独立站点纳入现有配置。文件含专用令牌，复制时保持仅管理员及对应代理进程可读。面板 HTTPS 由该代理终止，代理需要能访问宿主机的 IPv4 回环上游，例如宿主机上的服务或已使用宿主网络的容器。普通 Docker 桥接容器的回环属于它自身。

1. 检查域名、监听和独立配置文件名，确保新站点的 IPv4 绑定符合现有代理策略。现有站点和监听保持原配置。Caddy 使用既有证书签发机制，Nginx 示例使用已有证书路径与 `ngx_http_realip_module`，按实际证书位置调整新站点并核对模块。
2. 校验整个 Caddy 或 Nginx 配置，然后由代理管理员应用自己的变更。从约定的管理员 IPv4 打开新增域名完成 SQLite 和管理员初始化。其他 IPv4 在 `open` 前收到 403。回环代理也验证站点专用令牌及单一 IPv4 来源。
3. 用 `curl -4fsS https://<域名>/api/database-health` 验证经过共享代理的真实 HTTPS 路径。初始化完成后，使用现有 `open` 命令允许测试节点从 IPv4 接入。开放只更新 Forwardmax 自己的代理容器。

两种模式均使用独立的 `forwardmax-lab` Compose 项目、容器、IPv4 桥接网络和 `/opt/forwardmax-lab` 状态目录。重复安装保留原模式及端口。对于共享模式，先从现有代理中移除 Forwardmax 对应站点并应用，再执行 `sudo bash scripts/install-forwardmax-lab.sh uninstall --proxy-detached`。这样可避免该域名继续转到回环端口随后运行的其他应用。

## 经授权的 amd64 测试 VPS

`scripts/deploy-forwardmax-vps.sh DOMAIN EXPECTED_PUBLIC_IPV4` 合并了已验证镜像导入、只读预检、低内存主机专用 Swap、共享反向代理和 SQLite 初始化。通过 `sudo env "SSH_CONNECTION=${SSH_CONNECTION:-}" bash …` 保留 SSH 来源 IPv4。浏览器与 SSH 来源不同时通过 `FORWARDMAX_ADMIN_IPV4` 传入浏览器的公网 IPv4。

部署器默认从固定试验发布读取 amd64 Docker 归档，核对发布元数据中的源码提交、架构、压缩包 SHA-256 及载入后的镜像 ID。可通过 `FORWARDMAX_IMAGE` 指定已发布的 Forwardmax GHCR 摘要，并对照相同源码提交。使用本地已验证镜像 ID 时，升级和回滚前保留对应镜像或压缩归档。

标准 systemd Caddy 会通过专用站点加入现有配置，候选配置经校验且监听集合一致后才重载。TCP 80/443 空闲时，可启动专用 Caddy 边缘实例。其他服务占用端口时，部署器报告冲突；由现有代理管理员按共享模式纳入站点。证书签发后，从授权 IPv4 打开面板并完成首个管理员向导，再执行安装器的 `open` 接入测试 Agent。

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

## 当前测试主控升级

以下命令适用于已经初始化、状态目录为 `/opt/forwardmax-lab` 的 SQLite 测试主控。升级前保存一致性数据库和旧镜像，主控会短暂停止。脚本检查数据库、管理员和 HTTPS。升级使用原有共享 Caddy 站点和管理员。保留命令输出的备份 ID。[测试发布 v2.3.313](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.313)

```bash
forwardmax_phase031() (
  set -euo pipefail
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  curl -4fsSL --retry 3 --proto '=https' --proto-redir '=https' \
    https://github.com/mingeven/Forwardmax/releases/download/v2.3.313/forwardmax-source-2.3.313.tar.gz \
    -o "$work/source.tar.gz"
  printf '%s  %s\n' '5a03d61812d4280d895e171c41441734cf9bf489d8ac289cbeb10634a811eeb8' "$work/source.tar.gz" | sha256sum -c -
  tar -xzf "$work/source.tar.gz" -C "$work"
  scripts="$work/Forwardmax-2.3.313/scripts"
  case "${1:-upgrade}" in
    upgrade)
      sudo bash "$scripts/upgrade-forwardmax-vps.sh" \
        'ghcr.io/mingeven/forwardmax@sha256:316eda9b048eb04fbdffc783b3a0c1cc0e2610bb40fff1b5892c024aba9d3b38' \
        '7d12d687f79c278a031c64b52f5ad7417bfaa309'
      ;;
    rollback|open) sudo bash "$scripts/install-forwardmax-lab.sh" "$@" ;;
    *) printf '%s\n' 'Usage: forwardmax_phase031 [upgrade|rollback BACKUP_ID|open]' >&2; exit 2 ;;
  esac
)
forwardmax_phase031 upgrade
```

从原有 HTTPS 地址使用原管理员登录，检查 `/api/database-health`、面板版本和实时监控菜单。主控升级与节点维护分别执行。新增本地采集、Guard 会话和 FXP 入口统计使用 Agent v2.2.221 及 FXP v2.2.124。对授权测试节点在维护窗口逐台升级，并核对在线和转发状态。

需要回退时，在保留函数定义的同一 SSH 会话中执行以下命令，并替换备份 ID。新会话先粘贴上面的函数定义。

```bash
forwardmax_phase031 rollback '备份ID'
```

回退后由有权限的来源检查管理员、数据及 HTTPS。需要重新开放测试节点接入时执行 `forwardmax_phase031 open`。

## Phase 03.1 正式主控升级与回滚

下面命令适用于已经初始化、状态目录为 `/opt/forwardmax-lab` 的 SQLite 测试主控。命令锁定 v2.3.314 源码、镜像与发布清单，使用现有备份流程和共享 Caddy 站点。升级会短暂停止主控。保留输出的备份 ID。[正式发布](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.314) · [验收记录](MONITORING_ACCEPTANCE.md#phase-031-正式验收-v23314)

```bash
forwardmax_phase031_stable() (
  set -euo pipefail
  version=2.3.314
  source_sha='c4a78c60384050da01b4bd52a8eaecf5077086f4'
  image='ghcr.io/mingeven/forwardmax@sha256:55b84a82ebd6e31f47497e0cbc8b6cdb197e7ec7a3bcf5993feaf7e8ae15cdbd'
  manifest_sha256='8ad43262c19e298cad80cdd4a575435e85a1d2a1e6228e04c4bb6f364f4b5228'
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  base="https://github.com/mingeven/Forwardmax/releases/download/v$version"
  for file in forwardmax-release.json SHA256SUMS "forwardmax-source-$version.tar.gz"; do
    curl -4fsSL --proto '=https' --proto-redir '=https' --retry 3 "$base/$file" -o "$file"
  done
  printf '%s  %s\n' "$manifest_sha256" SHA256SUMS | sha256sum -c -
  awk -v source="forwardmax-source-$version.tar.gz" '
    $2 == source || $2 == "forwardmax-release.json" {print; count++}
    END {exit count != 2}
  ' SHA256SUMS | sha256sum -c -
  tar -xzf "forwardmax-source-$version.tar.gz"
  scripts="Forwardmax-$version/scripts"
  case "${1:-upgrade}" in
    upgrade) sudo bash "$scripts/upgrade-forwardmax-vps.sh" "$image" "$source_sha" ;;
    rollback|open) sudo bash "$scripts/install-forwardmax-lab.sh" "$@" ;;
    *) printf '%s\n' 'Usage: forwardmax_phase031_stable [upgrade|rollback BACKUP_ID|open]' >&2; exit 2 ;;
  esac
)
forwardmax_phase031_stable upgrade
```

主控回滚使用同一函数。替换备份 ID，核对数据库、登录和规则后恢复测试访问。新的 SSH 会话先加载上面的函数定义。

```bash
forwardmax_phase031_stable rollback '备份ID'
forwardmax_phase031_stable open
```

### systemd 测试节点升级与回滚

升级前保存已安装的 Agent、GOST 和 FXP 工件。升级入口复用该节点的 Token 与配置。确认主控已提供 Agent v2.2.222 后逐台执行。

```bash
(
  set -euo pipefail
  backup="$(sudo mktemp -d /var/backups/forwardmax-node.XXXXXX)"
  sudo chmod 700 "$backup"
  for component in forwardx-agent forwardx-runtime forwardx-fxp; do
    sudo cp -aL "/usr/local/bin/$component" "$backup/$component"
  done
  sudo bash -c 'cd "$1" && sha256sum forwardx-agent forwardx-runtime forwardx-fxp > SHA256SUMS' bash "$backup"
  printf 'Node backup: %s\n' "$backup"
  sudo fwxm agent upgrade
  sudo systemctl is-active forwardx-agent.service
)
```

节点回滚会重启 Agent。对带有 Guard 本地连接的节点先安排维护窗口。替换路径为上一段保存的备份目录，回滚后从主控检查节点上线、实际 TCP/UDP 和监控样本。

```bash
(
  set -euo pipefail
  backup='/var/backups/forwardmax-node.填写实际备份目录'
  sudo bash -c 'cd "$1" && sha256sum -c SHA256SUMS' bash "$backup"
  for component in forwardx-agent forwardx-runtime forwardx-fxp; do
    sudo install -m 0755 "$backup/$component" "/usr/local/bin/.$component.rollback"
    sudo mv -fT "/usr/local/bin/.$component.rollback" "/usr/local/bin/$component"
  done
  sudo systemctl restart forwardx-agent.service
  sudo systemctl is-active forwardx-agent.service
)
```

## Phase 04 候选测试与回滚

v2.3.315 的测试通道适用于现有 `/opt/forwardmax-lab` SQLite 测试主控。命令校验发布清单与源码归档，再根据本机架构使用固定镜像摘要升级。升级会短暂停止主控，并保存一致性 SQLite 备份和旧镜像。保留命令输出的备份 ID。[候选 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.315) · [验收](SMART_BALANCING_ACCEPTANCE.md)

```bash
forwardmax_phase04_candidate() (
  set -euo pipefail
  version=2.3.315
  source_sha='8a585b03e70abc45a571a356f7f5950c6dea5baa'
  image='ghcr.io/mingeven/forwardmax@sha256:a1b7e590c4c14f9ee321f78b9ebe5543bededc39e93582d4978b206cb4aa8660'
  manifest_sha256='7ff18761f3addb978b9f6148bc3189fde153d18c5a259c8a964fc5de973a3e85'
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  base="https://github.com/mingeven/Forwardmax/releases/download/v$version"
  archive="forwardmax-source-$version.tar.gz"
  for file in forwardmax-release.json SHA256SUMS "$archive"; do
    curl -4fsSL --proto '=https' --proto-redir '=https' --retry 3 "$base/$file" -o "$file"
  done
  printf '%s  %s\n' "$manifest_sha256" SHA256SUMS | sha256sum -c -
  awk -v archive="$archive" '
    $2 == archive || $2 == "forwardmax-release.json" {print; count++}
    END {exit count != 2}
  ' SHA256SUMS | sha256sum -c -
  tar -xzf "$archive"
  scripts="Forwardmax-$version/scripts"
  case "${1:-upgrade}" in
    upgrade) sudo bash "$scripts/upgrade-forwardmax-vps.sh" "$image" "$source_sha" ;;
    rollback|open) sudo bash "$scripts/install-forwardmax-lab.sh" "$@" ;;
    *) printf '%s\n' 'Usage: forwardmax_phase04_candidate [upgrade|rollback BACKUP_ID|open]' >&2; exit 2 ;;
  esac
)
forwardmax_phase04_candidate upgrade
```

新启用调度功能时，默认状态为关闭。验收时由管理员在「智能调度 → 调度策略」保存影子模式。暂停评估可在同一页面保存「关闭」。已使用 v2.2.222 Agent 和 v2.2.124 FXP 的节点继续沿用这些版本，节点备份和恢复命令见本页 systemd 节点维护部分。[操作步骤](SMART_BALANCING.md#启用与核对)

回滚恢复升级前的数据库与镜像。替换实际备份 ID，核对 HTTPS、健康、登录、规则和 Agent 重连后再恢复实验访问。新 SSH 会话先加载上面的函数定义。

```bash
forwardmax_phase04_candidate rollback '备份ID'
forwardmax_phase04_candidate open
```

## 出口执行隔离测试

主控与入口 Agent 仅在新建的 IPv4 隔离环境中以 `FORWARDMAX_ISOLATED_EXIT_EXECUTION=1` 启动。FXP 子进程继承入口 Agent 的环境。管理员在「智能调度 → 调度策略 → 隔离出口执行」保存 `isolated` 模式。测试要求显式配置现有隧道、规则编号、设备组、出口状态和容量，使用固定入口、前向 FXP v1 和 IPv4 字面量目标。测试流量限制在私有、环回或 `198.18.0.0/15` 隔离压测网段内。

在「智能调度 → 入口出口组管理」选择已启用的主机组生成安装命令。组命令需 HTTPS，在各出口节点以 root 执行相同命令。新节点获得独立身份并加入所选主机组，候选资格仍取决于运行时、探测和配置状态。既有节点用自己的恢复凭据，主机组页面支持手动调整成员。

关闭时在同一策略卡保存「关闭出口执行」，等待入口应用显式清除后核对新连接回到原有选路策略。测试镜像与数据的回滚使用现有备份及固定摘要流程。[专项验收](EXIT_EXECUTION_ACCEPTANCE.md)

授权历史长测使用独立 Linux 运行机和与源码一致的 CI 镜像，由夹具创建独立网络及资源组。主控和测试节点均由夹具临时启动，保留原始 JSONL 和校验和。现有部署继续沿用前述固定摘要、备份及关闭流程。[运行机条件、长测与校验命令](EXIT_EXECUTION_ACCEPTANCE.md#测试方法)

## Phase 05 隔离容灾与回退

在独立 IPv4 测试环境中同步使用已核对的主控、Agent 和 FXP 构建。主控及相关节点均需设置 `FORWARDMAX_ISOLATED_EXIT_EXECUTION=1` 与 `FORWARDMAX_ISOLATED_EXIT_RESILIENCE=1`。在隔离出口策略原配置中加入 `"resilience": {}` 使用默认探测及自治设置。整个关闭流程先在「调度策略」保存关闭，再到「故障管理」核对历史与规则，验证新连接恢复原路径。同一 FXP 进程中的既有 TCP 连接无需因策略关闭而重新连接。若需要回退镜像或 Agent 二进制，沿用本页备份及固定摘要流程，安排维护窗口处理所承载的连接。

CI 使用的临时容器与数据接口由夹具单独创建。当前候选发布使用 [Phase 06 L3](PHASE_06_DELIVERY.md#三级快速验收) 及发布镜像一致性校验。[容灾设置及验收边界](EXIT_RESILIENCE.md)

## Phase 05.1 发布前的备份与回退

未开启环境开关时，面板与 Agent 默认保留静态转发。隔离执行只覆盖 FXP v1 前向直连、IPv4 和 TCP 新连接。GOST、Guard、UDP、已有 TCP 连接和依赖外部代理的链路沿用现有规则。本构建的两个隔离开关仅供经授权的测试使用，生产启用前另行确认目标归属、受管网段、拓扑白名单和容量隔离。

在已批准的环境中，统一出口组仍从「智能调度 → 入口出口组管理」生成项目已有的 HTTPS 安装命令。同组新节点使用相同的登记命令，安装器生成独立身份并加入选定组。通过节点组核对新身份、转发引擎和容量探测后才把节点设为候选。组登记结束即可关闭或轮换组口令。既有节点升级使用自己的原始配置和身份。

紧急停止自动分配使用策略页的「关闭出口执行」，通过管理员授权通道应用到入口。随后核对已清除状态及新连接的原有静态选路。静态目标也有故障时，将受控出口设为排空并核对零新连接配额。控制网断开会保留有界自治，租约和自治窗口均到期后拒绝受管新连接。具备节点本地权限的维护人员可通过受限 Unix socket 清除指定隔离隧道的策略，清除会恢复原有静态行为，因此须先确认该静态路径适用。

在已核对提交的源码目录使用现有主控入口，参数必须取自人工批准的发布清单。升级脚本执行一致性备份并记录其编号。

```bash
sudo bash scripts/install-forwardmax-lab.sh backup
sudo bash scripts/upgrade-forwardmax-vps.sh "$FORWARDMAX_REVIEWED_DIGEST" "$FORWARDMAX_REVIEWED_COMMIT"
sudo bash scripts/install-forwardmax-lab.sh rollback "$FORWARDMAX_BACKUP_ID"
```

节点依次处理。升级前保存 Agent、GOST、FXP 可执行文件、原节点配置和身份，以及持久状态目录。备份须存放在仅运维可访问的位置，并记录同一节点身份。以下升级入口只应在完成发布审核并确认主控当前提供的是已核对的工件后运行。

旧版测试入口已启用容灾时，升级前先关闭出口执行并核对状态。升级后确认实际运行的 FXP 进程已使用新工件，再重新启用隔离策略并核对 `/var/lib/forwardx-agent/exit-resilience/` 中的受管标记。升级如需更换承载连接的旧运行时，先排空节点并安排维护窗口。

```bash
sudo bash -eu -c '
  umask 077
  backup=$(mktemp -d /var/backups/forwardmax-node.XXXXXX)
  for name in forwardx-agent forwardx-runtime forwardx-fxp; do
    cp -aL "/usr/local/bin/$name" "$backup/$name"
  done
  tar -C / -czf "$backup/local-state.tar.gz" etc/forwardx-agent var/lib/forwardx-agent
  (cd "$backup" && sha256sum forwardx-agent forwardx-runtime forwardx-fxp local-state.tar.gz > SHA256SUMS)
  printf "Saved %s\n" "$backup"
'
sudo fwxm agent upgrade
sudo systemctl is-active forwardx-agent.service
```

节点二进制回滚沿用本页 systemd 回滚命令，并首先验证备份 SHA-256。向缺少启动受管检查的旧二进制回滚前，先清除隔离容灾策略并核对路径，或者保持旧二进制停用且保留受管限制。仅在同一节点的恢复窗口确认需要时恢复身份与持久状态，禁止跨节点复制。受影响 TCP 会话需重新连接。健康检查覆盖主控、Agent 在线状态、实际 IPv4 TCP 与 UDP 探测、容量及转发监控。[发布准备清单](PHASE_05_1_STABILITY.md#发布准备清单)

## Phase 06 校验安装与运维

从已经审核的项目提交执行交付脚本。稳定包使用发布方核对过的 `SHA256SUMS` 摘要。主控检查清单、源码归档、镜像的 OCI 摘要、版本和架构，再复用原安装器。候选包在明确指定 `--candidate` 后用于授权隔离环境。候选安装沿用相同校验、备份与回滚流程。正式发布准备见 [Phase 06](PHASE_06_DELIVERY.md)。

以下命令使用可核对的既有稳定版 v2.3.314。升级到后续获批版本时，替换版本和审核通过的清单摘要。安装和升级仍使用 SQLite 和专属目录。

```bash
VERSION=2.3.314
REVIEWED_SUMS=8ad43262c19e298cad80cdd4a575435e85a1d2a1e6228e04c4bb6f364f4b5228
BUNDLE="$(mktemp -d)"
for file in SHA256SUMS forwardmax-release.json "forwardmax-source-$VERSION.tar.gz"; do
  curl -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/v$VERSION/$file" -o "$BUNDLE/$file"
done
scripts/forwardmax-delivery.sh check "$BUNDLE" "$REVIEWED_SUMS"
```

新装使用实际域名、主控绑定 IPv4 和初始化管理员来源 IPv4。共享模式只绑定本机 IPv4 回环的业务端口，代理所有者从输出路径取 Forwardmax 专属 Caddy 或 Nginx 配置并应用。独立模式使用本机 80/443。首次初始化完成后执行 `open`，共享站点按既有代理流程同步其准入配置。

```bash
sudo scripts/forwardmax-delivery.sh install "$BUNDLE" "$REVIEWED_SUMS" \
  "$PANEL_DOMAIN" "$BIND_IPV4" "$ADMIN_SOURCE_IPV4" --mode shared --port 9810
sudo scripts/forwardmax-delivery.sh open
```

已有主控运行升级入口。脚本使用现有事务化备份及回滚路径，并保留输出的备份 ID。手动恢复和版本回滚使用同一个经校验的快照。卸载共享部署前，由代理所有者移除 Forwardmax 独立站点；卸载会保留配置、备份和数据。

```bash
sudo scripts/forwardmax-delivery.sh upgrade "$BUNDLE" "$REVIEWED_SUMS"
sudo scripts/forwardmax-delivery.sh backup
sudo scripts/forwardmax-delivery.sh rollback "$BACKUP_ID"
sudo scripts/forwardmax-delivery.sh status
sudo scripts/forwardmax-delivery.sh logs
sudo scripts/forwardmax-delivery.sh uninstall --proxy-detached
```

Agent 固定下载版本使用面板版本号。管理员通过已核对镜像的 HTTPS 地址审查 `/api/agent/install.sh` 和 `/api/agent/discovery.sh`，将两个脚本 SHA-256 记录在变更单。节点侧入口用审核记录校验下载的脚本。面板安装器继续逐一校验版本化 Agent、FXP、GOST 二进制及本机 ELF 架构。组安装需要提供支持第二阶段脚本校验的面板。已有节点升级会核对本机保存的面板地址。

```bash
sudo scripts/forwardmax-agent-delivery.sh enroll "$HTTPS_PANEL" "$VERSION" \
  "$REVIEWED_INSTALLER_SHA" "$REVIEWED_DISCOVERY_SHA" "$EXIT_GROUP_ID" /root/forwardmax-exit-group.key
sudo scripts/forwardmax-agent-delivery.sh upgrade "$HTTPS_PANEL" "$VERSION" "$REVIEWED_INSTALLER_SHA"
sudo scripts/forwardmax-agent-delivery.sh status
sudo scripts/forwardmax-agent-delivery.sh info
sudo journalctl -u forwardx-agent --since '15 minutes ago' --no-pager
```

组密钥文件由 root 所有，权限为 0600。每台授权节点使用相同组配置并持有各自的注册身份。登记完成后关闭接入或轮换组密钥。节点升级前按 [节点备份与回滚](#phase-051-发布前的备份与回退) 保存本机配置、身份及工件；故障回退只使用同一节点的备份。维护窗口内用 `sudo fwxm agent uninstall` 确认卸载，涉及的现有连接会结束。

### 隔离出口紧急停止

主控在线时，从调度策略关闭出口执行，再核对入口收到清除状态及新连接的静态路径。只有在授权隔离入口和静态路径已确认安全时，使用本地 Unix socket。清除当前租约不会主动终止原连接；主控保持启用时可重新下发策略，因此仍需在主控关闭出口执行。

```bash
[[ "$TUNNEL_ID" =~ ^[1-9][0-9]*$ ]] || exit 2
FXP_SOCKET="/run/forwardx-agent/fxp-entry-group-v1-$TUNNEL_ID.json.sock"
sudo curl -fsS --unix-socket "$FXP_SOCKET" -H 'Content-Type: application/json' \
  --data '{}' http://localhost/tcp-exit-policy
sudo curl -fsS --unix-socket "$FXP_SOCKET" http://localhost/tcp-exit-faults
```

### 安装候选版

候选包用于授权隔离环境。以下命令固定候选源码和发布校验清单。在授权共享代理部署中，事先设置 `PANEL_DOMAIN`、`BIND_IPV4` 和 `ADMIN_SOURCE_IPV4`。升级后记录输出的备份编号。[候选验收](PHASE_06_DELIVERY.md#2026-11-30-快速验收及候选发布)

```bash
RELEASE_TAG=v2.3.315-phase06-rc.ed83aeab
VERSION=2.3.315
REVIEWED_SUMS=de483764ae39f1b721ce13a5b0d3f4df4b00ee6d49605044ab3072c27066496e
git clone --depth 1 --branch "$RELEASE_TAG" https://github.com/mingeven/Forwardmax.git Forwardmax-phase06
cd Forwardmax-phase06
test "$(git rev-parse HEAD)" = ed83aeabe3771b9d40f8306e5d2ea6e8686d2440 || exit 1
BUNDLE="$(mktemp -d)"
for file in SHA256SUMS forwardmax-release.json "forwardmax-source-$VERSION.tar.gz"; do
  curl -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$RELEASE_TAG/$file" -o "$BUNDLE/$file"
done
scripts/forwardmax-delivery.sh --candidate check "$BUNDLE" "$REVIEWED_SUMS"
sudo scripts/forwardmax-delivery.sh --candidate install "$BUNDLE" "$REVIEWED_SUMS" \
  "$PANEL_DOMAIN" "$BIND_IPV4" "$ADMIN_SOURCE_IPV4" --mode shared
# 已有主控使用升级命令
sudo scripts/forwardmax-delivery.sh --candidate upgrade "$BUNDLE" "$REVIEWED_SUMS"
# 使用升级日志给出的备份编号恢复
sudo scripts/forwardmax-delivery.sh rollback "$BACKUP_ID"
```

## 公网 IPv4 出口灰度

面板、Agent 和 FXP 的授权配置、固定工件安装、节点接入、紧急停止和回滚统一见灰度指南。新装或升级后，实际出口调度仍默认关闭。[公网 IPv4 灰度操作指南](PUBLIC_EXIT_ROLLOUT.md)

## v2.3.319 收尾候选版

[固定版本升级、备份与回滚](FINISHING_RELEASE.md) · [国内入口与 Po0](PO0_ENTRY.md) · [离线归档与恢复](OFFLINE_RECOVERY.md)

## HTTPS 正向代理试用

[独立测试 VPS 接入、域名与 ACME、备份和回退](HTTPS_PROXY_PHASE01.md)

## HTTPS 代理平台化管理

[Phase 02 运维与验收](HTTPS_PROXY_PHASE02.md) · [v2rayN 专用链接](HTTPS_PROXY_V2RAYN.md)

## v2.3.328 候选升级与回滚

以下命令锁定已通过双架构 CI 的候选版。请在现有 `/opt/forwardmax-lab` 主控的维护窗口执行。

```bash
(
  set -euo pipefail
  fmx_tag=v2.3.328-encrypted-ux-rc.875352ec
  fmx_sums=21580425d1929001f3a55c57c1e91a7f2016bf83877b72ab29bb59d093b91fa2
  [[ "$fmx_tag" =~ ^v2\.3\.328-encrypted-ux-rc\.[0-9a-f]{8}$ && "$fmx_sums" =~ ^[0-9a-f]{64}$ ]]
  fmx_work=$(mktemp -d)
  cd "$fmx_work"
  fmx_repo=https://github.com/mingeven/Forwardmax/releases/download
  curl -q -4fsSL --proto '=https' --proto-redir '=https' "$fmx_repo/$fmx_tag/SHA256SUMS" -o SHA256SUMS
  printf '%s  SHA256SUMS\n' "$fmx_sums" | sha256sum -c --strict
  curl -q -4fsSL --proto '=https' --proto-redir '=https' "$fmx_repo/$fmx_tag/panel-release-upgrade.sh" -o panel-release-upgrade.sh
  awk '$2 == "panel-release-upgrade.sh" {print; count++} END {if (count != 1) exit 1}' SHA256SUMS | sha256sum -c --strict -
  sudo bash ./panel-release-upgrade.sh "$fmx_tag" "$fmx_sums"
)
```

升级脚本会备份旧 SQLite 与镜像并打印备份编号。已有 Agent 2.2.228 可以继续转发。启用新诊断或 REALITY 运行证据时，先在入口备份并安排维护窗口，再按 [节点升级](FINAL_HANDOVER.md) 使用本候选的 `forwardmax-agent-delivery.sh` 和已核对的安装器摘要执行：

```bash
read -rp '主控 HTTPS 地址 ' HTTPS_PANEL
read -rp '已审查的该主控安装脚本 SHA-256 ' INSTALLER_SHA
sudo bash "$FMX_TOOLS/scripts/forwardmax-agent-delivery.sh" upgrade "$HTTPS_PANEL" 2.3.328 "$INSTALLER_SHA"
sudo fwxm agent status
```

手动备份与恢复使用经校验的源码包中维护工具。用当前主控自己的备份编号回退。先记录升级后新增的变更，停止并确认撤销快照不包含的规则。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" backup
read -rp '要恢复的本机备份 ID ' BACKUP_ID
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID"
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" status
```

[单机多入口与网络诊断](MULTI_INGRESS.md) · [专项验收](MULTI_INGRESS_ACCEPTANCE.md)

## v2.3.329 定向回滚候选

含旧 VLESS + REALITY 或 Hysteria2 资源的安装，先保存升级前的主控、节点与 DNS 备份。主控先升级，按「链路管理 → 端口转发 → 旧版接入规则迁移」等待旧 Agent 回执后再升级节点。只使用候选 Release 对应的 `panel-release-upgrade.sh`、`SHA256SUMS` 与不可变镜像摘要。[旧规则迁移和回滚](TARGETED_ROLLBACK.md)

[固定候选升级、备份及回滚命令](TARGETED_ROLLBACK_DEPLOYMENT.md) · [验收证据](TARGETED_ROLLBACK_ACCEPTANCE.md)
