# Forwardmax 最终交接

## 交接基线

收尾分支为 `release/final-stabilization`，继承 Phase 02 交接 `1f28bfa8424e3579d3aec91ef33c0a0b372e1ac4` 及已验证候选 `v2.3.322-https-platform-rc.84884193`。本轮面板为 `2.3.323`，Agent `2.2.225`、FXP `2.2.125`、GOST Runtime 跟随既有固定工件。项目转入维护。生产主控、Po0、NY、江苏 BGP 入口及直播现网没有执行部署或压测。

当前用户功能包括普通 GOST 转发、ForwardX V1 固定或原生出口组、主机及规则实时 Mbps、账单和流量管理，以及纳管主机上的 HTTPS 正向代理、标准链接、v2rayN 链接、独立用量、公共域名和独立主机邮件。旧规则、节点、其他底层运行时与历史数据继续兼容。公开操作入口以面板内置帮助为准。 [原生转发](FINISHING_RELEASE.md) · [HTTPS 核心](HTTPS_PROXY_PHASE01.md) · [v2rayN](HTTPS_PROXY_V2RAYN.md) · [代理平台化](HTTPS_PROXY_PHASE02.md)

## 架构与关键数据

| 层 | 职责和位置 |
| --- | --- |
| 面板 | Node.js 22、Express、tRPC、React 及 Vite。管理配置、权限、注册及监控。主要入口为 `server/routers`、`client/src`。 |
| Agent | Go 1.24。使用认证管理通道同步配置，持有节点身份，管理本地进程并上报。新连接转发和已有连接的生命周期在节点。 |
| GOST 和 FXP | GOST 负责普通端口转发等已有路径。FXP 负责 ForwardX 隧道，V1 TCP 支持固定出口和原生出口组。 |
| HTTPS 代理 | 面板通过认证 Agent 通道交付配置。每资源一个独立子进程，负责 IPv4 HTTPS、认证、ACME 和计量。主控探测只访问该资源登记 IPv4 及已固定的出站验证目标。 |
| 数据库 | `server/dbSchema.ts` 负责向后兼容 DDL，`drizzle/schema.ts` 及 `server/repositories` 负责常规访问。核心表包括 `users`、`hosts`、`tunnels`、`forward_rules`。代理使用 `https_proxies`、`https_proxy_domains`、`https_proxy_domain_grants`、`https_proxy_traffic`。邮件去重在 `host_email_deliveries`。 |

管理层与数据流路径独立。现有主机 Mbps 仍按业务网卡采集，代理累计量只统计该资源经过转发边界的字节。新计量至少需要 Agent 2.2.225。台账通常每 5 秒落盘，突然断电可能丢失未写入窗口。离线重连可补传当前累计值及近 62 天分日数据，无法从旧版 Agent 补算。 [架构](ARCHITECTURE.md) · [监控](MONITORING_ARCHITECTURE.md) · [兼容矩阵](COMPATIBILITY.md)

## 安全边界与已修复问题

- 修复后台将实际代理检查的毫秒时间戳与秒数比较，造成周期性复测停滞。过期或已由新鲜 TCP/TLS 失败推翻的成功状态不会继续显示正常。临近到期的可信证书仍支持实际代理复测。
- 代理创建和清理失败按资源保存。临时 DNS、Cloudflare、Agent 不在线及探测排队采用退避，最多自动尝试八次，管理员修复后可安全手动重试。已签发证书仍由节点独立管理，续期失败不会删除现有有效证书。
- 新的主机提醒仅用 IPv4 SMTP。临时 IPv4 解析失败进入既有限次重试。送达状态不明时保留占用记录，避免主控重启后重复发送。只向管理员明确配置的运维地址提供主机运维信息。
- 主控备份新增本项目的入站配置归档，只有写完文件和校验清单的备份才会公开备份 ID。恢复拒绝必需文件漏写 SHA-256 的清单，已有完整旧备份仍可恢复。

资源访问使用服务器端权限。初始管理员管理公共域名配置和授权，受委派的已有管理员可用公共域名，普通账号仍可在其获准主机上使用自定义域名。代理凭据及分享链接由资源所有者读取。Cloudflare Token 与代理凭据使用主控密钥加密，Agent 仅接收代理认证摘要。原有 SMTP 配置及节点身份受后台权限和备份权限保护。SQLite、主控密钥、节点身份、证书及备份须在受限路径保存，屏幕截图和公开附件使用测试数据。新增 Cloudflare、服务器运维邮件、实际代理检测按 IPv4 连接。 [安全说明](SECURITY.md) · [通信范围](EXTERNAL_CONNECTIONS.md)

## 配置、安装与维护入口

- 测试主控固定项目名 `forwardmax-lab`，路径 `/opt/forwardmax-lab`。`lab.env`、对应 Compose 与 Caddyfile 共同确定镜像、域名、共享代理和来源地址。SQLite 默认 `data/forwardx.db`，默认持久主控密钥 `data/jwt.secret`。使用单独的部署密钥文件或环境设置的实例须独立归档该配置。
- 新主控用同版已核验工具 `forwardmax-delivery.sh --candidate install BUNDLE_DIR REVIEWED_SHA256SUMS DOMAIN BIND_IPV4 ADMIN_SOURCE_IPV4 --mode shared --port 9810`。共享 Caddy/Nginx 由原有代理管理员应用本项目生成的站点片段。现有主控使用 `upgrade`，保留当前 Compose 项目、绑定及数据。首次设置来自指定管理员 IPv4。
- 节点设置位于 `/etc/forwardx/agent` 或旧路径 `/etc/forwardx-agent`，持久状态位于 `/var/lib/forwardx-agent`。HTTPS 代理的子目录包含本地配置、证书及私钥、计量台账。节点二进制位于 `/usr/local/bin`。通过面板「主机管理」生成接入命令，或使用同版 Agent 工具和已核验安装脚本。这个收尾版本无需升级已经运行 Agent 2.2.225 的节点。
- 国内入口和 Po0 使用独立 IPv4 管理及业务通道。管理代理可让节点从主控取得组件，实际业务转发使用本地路由。旧控制台及已有生产链路没有迁移。 [国内入口与 Po0](PO0_ENTRY.md) · [离线安装及归档](OFFLINE_RECOVERY.md) · [部署与 Agent 维护](DEPLOYMENT.md)

## 备份、恢复与回滚

主控 `backup` 会短暂停止面板以得到一致的 SQLite 及配套密钥。保存备份 ID、`data.tar`、`lab.env`、`image`、`SHA256SUMS` 及存在时的 `ingress.tar`。设置 `FORWARDMAX_SAVE_ROLLBACK_IMAGE=1` 同时归档镜像。通过同版已校验工具运行。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" backup
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" status
```

共享代理上实际加载的站点配置和使用的站点证书由代理管理员独立备份。独立 Caddy 的数据、配置卷分别是 `forwardmax-lab_caddy-data` 和 `forwardmax-lab_caddy-config`，需要跨主机迁移时随实例受限归档。自动回滚保留现用入口配置，专属反代归档供核对及手工恢复。共享代理的其他站点保持独立。

```bash
read -rp '同一主控的备份 ID ' BACKUP_ID
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID" &&
  sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" status
```

上面的命令同时恢复备份对应的数据库和镜像，备份之后新增的数据不会进入恢复后的数据库。工具将回滚前目录保留在输出的 `.restore.*/previous-data`。回滚后从获准的来源 IPv4 核对 HTTPS、数据、Agent 上线及转发。仅切换应用镜像与恢复数据库是两项操作，旧版对新库的读写兼容性须单独证明。跨版本或密钥位置改变时应在隔离环境先验证。回到支持公共域名前的版本前，从新面板处理计划回收的代理并按 Zone、记录 ID 核实 DNS 清理。保留现有代理时应同步保管其 DNS 所有权记录。

节点在维护窗口通过帮助中心「系统维护 → 节点备份、恢复和版本回滚」备份三个二进制、身份、私有配置和状态目录后校验再还原，只使用同一节点的备份。停止或重启 Agent 可能影响该节点的传输以及 HTTPS 代理连接。二进制回退优先保留当前身份及本地台账。状态丢失时从经校验的同一节点归档恢复证书和台账，先保留当前目录供事后核对。 [离线恢复及节点命令](OFFLINE_RECOVERY.md) · [HTTPS 代理运维](HTTPS_PROXY_PHASE02.md#备份与回退)

### 同一节点的备份与恢复

节点备份包含独立的 Agent 身份、实际运行组件、HTTPS 代理证书和私钥及流量台账。以下命令只用于获准维护的节点，会短暂停止 Agent。请选择无业务窗口。

```bash
sudo bash <<'NODE'
set -euo pipefail
umask 077
systemctl is-active --quiet forwardx-agent.service
backup=$(mktemp -d /var/backups/forwardmax-node.XXXXXX)
for name in forwardx-agent forwardx-runtime forwardx-fxp; do
  cp -aL "/usr/local/bin/$name" "$backup/$name"
done
trap 'systemctl start forwardx-agent.service' EXIT
systemctl stop forwardx-agent.service
paths=()
for path in etc/forwardx/agent etc/forwardx-agent var/lib/forwardx-agent; do
  if [[ -d "/$path" ]]; then paths+=("$path"); fi
done
tar -C / -czf "$backup/node-state.tar.gz" "${paths[@]}"
(cd "$backup" && sha256sum forwardx-agent forwardx-runtime forwardx-fxp node-state.tar.gz > SHA256SUMS)
printf '节点备份：%s\n' "$backup"
NODE
```

仅回退二进制时保留正在使用的身份和状态。确认同节点备份之后执行。若恢复的是丢失的节点身份、TLS 或台账，从经校验的归档恢复到已清空且获准的同节点替换环境，现用节点应先完成额外备份。

```bash
read -rp '同一节点的备份绝对路径 ' NODE_BACKUP
sudo bash -euc '
  cd -- "$1"
  sha256sum -c --strict SHA256SUMS
  for name in forwardx-agent forwardx-runtime forwardx-fxp; do
    install -m 0755 "$name" "/usr/local/bin/.$name.rollback"
  done
  systemctl stop forwardx-agent.service
  for name in forwardx-agent forwardx-runtime forwardx-fxp; do
    mv -fT "/usr/local/bin/.$name.rollback" "/usr/local/bin/$name"
  done
  systemctl start forwardx-agent.service
  systemctl is-active forwardx-agent.service
' bash "$NODE_BACKUP"
```

```bash
read -rp '同一节点的备份绝对路径 ' NODE_BACKUP
sudo bash -euc '
  cd -- "$1"
  sha256sum -c --strict SHA256SUMS
  if systemctl is-active --quiet forwardx-agent.service; then
    printf "%s\n" "请先在核准的维护环境停止该节点的 Agent" >&2
    exit 1
  fi
  for path in /etc/forwardx/agent /etc/forwardx-agent /var/lib/forwardx-agent; do
    if [[ -e "$path" || -L "$path" ]]; then
      printf "现有目录须先独立保留 %s\n" "$path" >&2
      exit 1
    fi
  done
  tar -xzf node-state.tar.gz -C /
  systemctl start forwardx-agent.service
' bash "$NODE_BACKUP"
```

## 发布、归档和维护流程

原生 GitHub Actions 从同一 SHA 构建 AMD64/ARM64，核对源码、Node 与 Go 版本、镜像平台、容器启动和组件。收尾候选同时要求原生转发专项和 HTTPS 专项通过。发布使用 GHCR 不可变索引、Linux 多架构二进制、SPDX SBOM、源码及可离线部署的运行包。保存 Release 的 `SHA256SUMS`、`forwardmax-release.json`、发布标签及验收附件。完整 Git 历史可按离线恢复手册保存 Git bundle。 [构建与发布](SELF_HOSTED_RELEASE.md) · [测试入口](TEST_PLAN.md)

远端默认 `main` 当前是 ForwardX 基线 `fad87f16d2e3886a2d4aad7f8af7c9f7176cecad`，是收尾分支的祖先。正式合并使用 `release/final-stabilization → main` 普通 PR，由仓库所有者核对阶段提交范围、评审差异和候选证据后合并，保留历史和既有标签。在最终获批的源码 SHA 上按发布流程创建未使用的稳定标签；候选测试记录、镜像、SBOM 与摘要必须继续对应同一源码。当前阶段未变更默认分支或正式 Release。

稳定发布前需要在明确授权的真实 VPS 进行轻量验收，包括指定 Cloudflare Zone 的真实记录生命周期、真实 SMTP TLS 投递及去重、独立国内观测节点覆盖和 IPv4 出站，以及有代表性的 Ubuntu 20.04/22.04 原生安装、重启、备份及回退。Po0 的广州至香港私网源地址和线路约束须另行授权。隔离验收和历史压力证据分别保存。本轮仅开展短时容器测试，长期低内存运行指标仍待真实 VPS 观察。

后续针对可复现缺陷修复，先查已有数据面与权限边界，明确变更面再做相关回归。可移植数据库迁移只做增量，依赖升级需检查双架构及混合版本兼容。保持 [AGPL-3.0](../../LICENSE)、[第三方声明](../../THIRD_PARTY_NOTICES.md) 和 [上游署名审计](LICENSE_AUDIT.md)。

## 最终候选及验收结果

候选版 v2.3.323-final-rc.9db5a3c5 使用源码 9db5a3c5d91d18c6e21c78e2036b4e708fae80c3，镜像 ghcr.io/mingeven/forwardmax@sha256:8440d4bd6d4e1229fe738e79306f613234b1764f6c699b602304837e498f5b1c。双架构镜像、工件 SHA-256、源码、SBOM 和校验清单一致。AMD64 和 ARM64 的 Agent、FXP 和 GOST 六项二进制 SHA-256 均与上一候选相同。正式标签继续等待真实环境验收。 [候选 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.323-final-rc.9db5a3c5) · [完整 CI](https://github.com/mingeven/Forwardmax/actions/runs/47294869995) · [发布清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/forwardmax-release.json)

| 验收项 | 结果 |
| --- | --- |
| 普通转发、隧道和监控 | 实际 IPv4 GOST TCP 与 UDP 回显、FXP V1 固定隧道、轮询、扩容和出口故障通过，保留未受影响的 TCP 连接。规则实测入/出为 0.65/0.65 Mbps，主机为 1.33/1.36 Mbps。 |
| HTTPS 与恢复 | Chromium 实际创建自定义域名代理，验证域名、端口冲突、TLS/ACME 路径、账号认证和实际 IPv4 出站。主控停止时代理和既有 GOST 连接继续工作，恢复后同一认证凭据、域名及 8089 字节累计可读。Agent 重启前后读数为 8089 / 8089 字节。v2rayN 桌面原始证据沿用 Phase 01.1，本轮相关剪贴板回归通过。 |
| 公共域名和隔离 | 隔离 Cloudflare API 创建 DNS Only A，验证重复域名、普通用户权限、冲突及记录所有权清理。SQLite 测试覆盖委派、撤销和退避耗尽后手动重试。 |
| 计量与邮件 | SQLite 回归覆盖跨周期、去重、过期状态和旧节点兼容。隔离 TLS SMTP 实收测试、到期和流量各一封，验证重启去重和有界重试。 |
| 界面 | Chromium 打开新版 HTTPS 代理、授权、主机流量及 SMTP 提醒。宽屏及 390 像素主机流量区域均通过。 |
| 部署与回滚 | IPv4 共享反代在设置前的来源 IPv4 限制、设置后 Agent 接入及面板限制通过。SQLite 备份回放执行了 quick_check，并拒绝篡改或缺少必需校验项的清单。生产 Caddy、真实 VPS、主机及节点回滚未操作。 |

[原生转发原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/native-operations.jsonl) · [HTTPS、恢复及资源原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/https-proxy-acceptance.jsonl) · [代理管理](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/https-proxy-running.png) · [主机流量宽屏](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/hosts-network-traffic.png) · [主机流量窄屏](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/hosts-network-traffic-narrow.png) · [邮件设置](https://github.com/mingeven/Forwardmax/releases/download/v2.3.323-final-rc.9db5a3c5/host-email-reminders.png)

### 资源快照

主控及 Agent 各独立在实际 cgroup v2 2 核、1 GiB、无 Swap 下运行。CPU 是采样间隔的容器累计使用量折算成单核百分比，控制面窗口约 10.1 秒，后续 82.7 秒涵盖代理部署、Chromium、访问和 SMTP，Agent 容器同时包含 GOST 及代理子进程。内存使用量来自 cgroup，包含容器的应用进程、子进程、缓存及采样工具。镜像由 tini 运行，原始附件中的 PID 1 RSS 和 FD 属于 tini。面板与 Agent 进程本身的 RSS 和 FD 本轮未单独测量。两个容器的 oom_kill 均为 0。

| 容器 | 短时控制面 CPU | 功能验收期 CPU | 内存使用量控制面 → 功能验收 | 容器峰值 |
| --- | --- | --- | --- | --- |
| 主控 | 1.26% | 2.43% | 106.0 → 123.4 MiB | 123.4 MiB |
| Agent | 0.46% | 0.54% | 17.3 → 54.6 MiB | 54.6 MiB |

SQLite 快照含数据库、WAL 及共享内存，控制面窗口末 2493304 字节，功能验收末 3300824 字节。结果是短时容器验收证据，实际低配 VPS 长期趋势、各子进程 CPU 及独立监控通信字节仍依靠现场观察或历史专项证据。 [历史资源](RESOURCE_BENCHMARK.md)

## 候选主控升级和备份工具

以下命令适用于已初始化的 /opt/forwardmax-lab SQLite 主控。升级会短暂停止面板，校验升级脚本、清单和源码后使用固定镜像摘要。保存 Pre-upgrade backup ID。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.323-final-rc.9db5a3c5
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/panel-release-upgrade.sh" -o panel-release-upgrade.sh
  printf '%s  panel-release-upgrade.sh\n' 628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1 | sha256sum -c -
  sudo bash panel-release-upgrade.sh "$tag" 789919fbacbaeace1debb353df681680f5f5b86d9c63cdd81bce45a9013cd018
)
```

在同一 Bash 会话准备固定版本工具。使用上面的备份、恢复及状态命令，或者在空实例执行安装。安装前替换域名、绑定 IPv4 和首次访问管理员 IPv4。

```bash
FMX_TAG=v2.3.323-final-rc.9db5a3c5
FMX_SUMS=789919fbacbaeace1debb353df681680f5f5b86d9c63cdd81bce45a9013cd018
FMX_TOOLS=$(mktemp -d)
(
  set -euo pipefail
  umask 077
  cd "$FMX_TOOLS"
  archive=forwardmax-source-2.3.323.tar.gz
  for file in SHA256SUMS forwardmax-release.json "$archive"; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
      "https://github.com/mingeven/Forwardmax/releases/download/$FMX_TAG/$file" -o "$file"
  done
  printf '%s  SHA256SUMS\n' "$FMX_SUMS" | sha256sum -c -
  for file in forwardmax-release.json "$archive"; do
    awk -v file="$file" 'NF==2 && $2==file {print; count++} END {if(count!=1) exit 1}' SHA256SUMS |
      sha256sum -c --strict -
  done
  tar -xzf "$archive" --strip-components=1 "Forwardmax-2.3.323/scripts" "Forwardmax-2.3.323/deploy"
  bash scripts/forwardmax-delivery.sh --candidate check "$FMX_TOOLS" "$FMX_SUMS"
) || unset FMX_TOOLS
```

```bash
test -n "${FMX_TOOLS:-}" &&
  sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" --candidate install "$FMX_TOOLS" "$FMX_SUMS" \
    panel.example.com 192.0.2.10 198.51.100.20 --mode shared --port 9810
```
