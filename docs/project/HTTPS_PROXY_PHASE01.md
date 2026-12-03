# HTTPS 正向代理 Phase 01

本功能适用于支持 HTTPS 正向代理及用户名密码认证的客户端。客户端先与代理 VPS 建立 TLS，再发送普通 HTTP 请求或 CONNECT 隧道请求。HTTPS 目标站点的证书仍由客户端校验。代理协议使用 HTTP/1.1，支持浏览器等轻量网络业务。普通 HTTP 请求的最长处理时间为 90 秒，单条 CONNECT 隧道最长保留 2 小时。面板只下发配置、显示状态以及发起一次部署验证或手动检测。业务数据经所选 VPS 出站。

基线为 v2.3.319，开发分支为 `feature/https-proxy-phase01`。面板版本为 2.3.320，选作代理的 VPS 需要 Agent 2.2.224。FXP 2.2.125 和 GOST Runtime 无新版本，现有普通转发节点无需为了这个功能升级。未对生产服务器、NY 或 Po0 执行部署。

GOST Runtime 3.2.6-forwardx.2 的配置展开确认 `https://` 监听包含 HTTP 代理、TLS 和用户名密码认证。现有托管路径没有覆盖这类代理的独立证书续期、实际目标 IPv4 校验及逐节点状态。本阶段把这些能力放在独立的 Agent 子进程，GOST Runtime 继续承载已有的转发。子进程使用现有 Agent 的认证配置通道和启动机制，代理生命周期不触发 GOST 或 FXP 重载。

## 候选发布与验收结果

- 候选标签为 `v2.3.320-https-proxy-rc.84eaeb05`，源码提交为 `84eaeb05f6a4e318c0bc8615e1ad6a81fcdf6e18`。原生 AMD64 和 ARM64 均通过面板启动、SQLite 和组件工件检查。两种架构对应的镜像摘要、源码标签及 SBOM 已核对。 [候选发布](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.320-https-proxy-rc.84eaeb05) · [GitHub Actions](https://github.com/mingeven/Forwardmax/actions/runs/47056270660)
- 使用镜像 `ghcr.io/mingeven/forwardmax@sha256:b488ac28b54ff5210744f8c419ab4d61a95065616edab71009a2b47a2eccc76a`。发布清单与各工件 SHA-256 随候选发布。 [版本清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/forwardmax-release.json) · [SHA256SUMS](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/SHA256SUMS)
- Chromium 通过面板创建代理。独立 IPv4 网络实测 HTTP、HTTPS CONNECT、正确凭据、匿名及错密拒绝、保留地址限制、错误 A 记录、AAAA 检测和端口冲突。完成 Agent 容器重启后代理恢复及同一身份复核、跨用户查看和操作拒绝、节点定向删除，以及代理生命周期操作期间既有 GOST TCP 连接继续收发。 [原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/https-proxy-acceptance.jsonl)
- 截图来自同一候选镜像。Chromium 使用隔离的测试入口。控制 API、Agent 注册和代理数据请求使用各自经过验证的 TLS，代理证书由隔离 CA 签发。 [创建表单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/https-proxy-create.png) · [运行列表](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/https-proxy-running.png) · [代理详情](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/https-proxy-details.png)

## 升级现有 SQLite 试用主控

在已经初始化、使用 `/opt/forwardmax-lab` 的试用主控执行。命令校验并保留同版本工具，沿用共享或独立反代配置。请记录升级输出中的备份 ID。升级期间面板会短暂离线。

```bash
sudo bash <<'FMX'
set -euo pipefail
umask 077
base=https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05
source_sha=84eaeb05f6a4e318c0bc8615e1ad6a81fcdf6e18
inventory_sha=9fad2edf2b5afe03a53d5287a2c3f17c5e1855c045207c96864c46342132ecfa
toolkit=/opt/forwardmax-rollout/v2.3.320-https-proxy-rc.84eaeb05
[[ -f /opt/forwardmax-lab/lab.env ]]
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
archive=forwardmax-source-2.3.320.tar.gz
for asset in SHA256SUMS forwardmax-release.json "$archive"; do
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 "$base/$asset" -o "$asset"
done
printf '%s  SHA256SUMS\n' "$inventory_sha" | sha256sum -c --strict -
for asset in forwardmax-release.json "$archive"; do
  awk -v name="$asset" '$2 == name { print; n++ } END { if (n != 1) exit 1 }' SHA256SUMS |
    sha256sum -c --strict -
done
jq -e --arg sha "$source_sha" '.source_sha == $sha and .channel == "test" and .panel_version == "2.3.320"' forwardmax-release.json
install -d -m 0755 "$toolkit"
tar -xzf "$archive" --strip-components=1 -C "$toolkit" Forwardmax-2.3.320/scripts Forwardmax-2.3.320/deploy
bash "$toolkit/scripts/forwardmax-delivery.sh" --candidate upgrade "$work" "$inventory_sha"
FMX
```

也可使用独立升级脚本。先校验脚本自身的 SHA-256 `628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1`，再向它传入标签 `v2.3.320-https-proxy-rc.84eaeb05` 和 `SHA256SUMS` 文件摘要 `9fad2edf2b5afe03a53d5287a2c3f17c5e1855c045207c96864c46342132ecfa`。 [升级脚本](https://github.com/mingeven/Forwardmax/releases/download/v2.3.320-https-proxy-rc.84eaeb05/panel-release-upgrade.sh)

## 选择试用 VPS 和域名

1. 使用独立且获授权的 Linux amd64 或 arm64 测试 VPS。确认 VPS 具备可从公网到达的 IPv4，且主控能访问它的监听端口。新 VPS 在主控「主机管理」使用对应主机的安装命令接入。已纳管的测试 VPS 在维护窗口升级 Agent。
2. 在 DNS 服务商添加 A 记录，例如把 `sg01.proxy.example.com` 指向该 VPS 的公网 IPv4。使用多条 A 记录时，所有解析结果必须指向所选节点的同一 IPv4。移除该名称的 AAAA，关闭该记录的 CDN 代理功能，等记录生效后再检测。
3. 「HTTPS 代理 → 创建代理」选择在线主机，填写节点名称、域名和监听端口。默认 443。域名要专用于此代理。用户名和密码可留空，由面板生成。手工密码至少 12 个字符，用户名不能包含冒号。
4. 点击「检测配置」。面板核对主机能力、A 和 AAAA，询问 Agent 实际尝试绑定 IPv4 端口。若端口被现有业务占用，选择另一个监听端口，再核对证书验证端口。一旦 DNS 生效可直接重新检测。
5. 点击「创建代理」。节点依次报告配置、证书和监听状态。面板随后校验外层 TLS、发送带认证的 CONNECT、校验目标 HTTPS 并记录实际 IPv4 出站。代理只有在这次实际请求成功后才显示已运行。可以用「检测」重新发起网络验证。
6. 在「查看与复制」主动显示并复制自己的连接信息。支持 HTTPS 代理的客户端可导入完整链接，也可分别填写域名、端口和凭据。完整链接含密码，勿发到群聊、工单或截图。

## 端口及证书

| 情况 | 行为 |
| --- | --- |
| 公网 TCP 80 可用 | 可使用 HTTP-01。Agent 仅在 ACME 验证时短暂监听专用挑战端点。 |
| TCP 80 已被占用且公网 TCP 443 可用 | 使用 TLS-ALPN-01。服务端口为 443 时，由代理自己的 TLS 监听完成该握手。使用自定义代理端口时，Agent 临时开启独立的 IPv4 443 验证监听。 |
| 代理所选端口已有进程或面板 TCP 规则占用 | 检测报冲突。保留原进程和配置。 |
| TCP 80 和 443 均无可用验证路径 | 换一台独立代理 VPS，或由管理员提前提供空闲且可达的端口。 |
| 本地端口能绑定但 CA 连接失败 | 检查 VPS 安全组、入站端口映射、DNS 公网记录、系统时间和节点出站 HTTPS，然后等待界面显示的重试条件。实际公网可达性由 CA 验证。 |

首次部署默认使用 Let's Encrypt 正式环境。隔离测试可向面板进程传入 `FORWARDMAX_HTTPS_PROXY_ACME=staging` 后新建一条资源，页面将标记测试 CA。切换正式环境时移除该环境变量，删除测试资源，等待节点确认清理，再创建同域名正式资源。ACME 测试证书不具备公开信任，面板将跳过真实可用性判定。

证书剩余不足 30 天时 Agent 会尝试续签。成功时在验证域名和完整链后原子替换文件，并为新 TLS 握手加载新证书。续签失败时仍使用原有效证书，界面显示异常并保留限频记录。失败后至少等待 3 小时再尝试，证书过期后暂停新 TLS 握手。服务目录和证书文件仅节点运维账户可读取。

可用以下实际请求复核。将域名、端口和用户名替换为测试配置。curl 将交互式要求输入密码。返回应为代理 VPS 的公网出口 IPv4。若节点经过运营商 IPv4 NAT，出口可能不同于该 VPS 的入站 IPv4，先核对网络配置。

```bash
read -rp '代理域名 ' PROXY_DOMAIN
read -rp '代理端口 ' PROXY_PORT
read -rp '代理用户名 ' PROXY_USER
curl -q -4fsS --max-time 15 --noproxy '' \
  --proxy "https://$PROXY_DOMAIN:$PROXY_PORT" --proxy-user "$PROXY_USER" \
  https://api.ipify.org
printf '\n'
```

## 生命周期、安全及排查

Agent 2.2.224 使用现有认证 HTTPS 管理通道接收配置，并按资源 ID 启动单独的子进程。安装器管理 Agent 的自动启动。Agent 恢复后使用本机保留的有效代理配置；主控离线期间，运行中的代理仍由 Agent 管理。代理自身重启、停用、删除或改密会关闭该代理的连接。删除须等 Agent 确认后才释放域名和端口记录。日志和界面显示阶段与诊断代码。

```bash
sudo fwxm agent status
sudo journalctl -u forwardx-agent.service -n 80 --no-pager
sudo ss -4ltnp
dig -4 +short A sg01.proxy.example.com
dig -4 +short AAAA sg01.proxy.example.com
```

仅使用 IPv4 入站、IPv4 DNS 和 IPv4 实际拨号。在拨号前核查每条目标 A 记录并使用已校验的地址。会拒绝回环、内网、链路本地、元数据、保留网段和本节点地址。仅有 IPv6 的目标会明确失败。代理要求用户名和密码，面板对每个 HTTPS 管理接口校验权限。用于复制的密码以面板密钥加密，Agent 独占目录中仅保存认证摘要。管理员可以管理资源状态，凭据仅供该资源的所有者查看。

新增可选外联包括代理节点对 Let's Encrypt 的 ACME 请求、对目标域名的 DNS 查询，以及面板发起的固定 IPv4 HTTPS 验证。停用或删除该代理后停止其证书请求。完整外联范围见 [外部通信](EXTERNAL_CONNECTIONS.md)。

## 主控及节点备份与回退

适用于独立 `/opt/forwardmax-lab` SQLite 试用主控。主控升级期间短暂离线。备份须与同一面板持久化密钥一起保管，否则已储存的 HTTPS 代理凭据无法解密。数据库、主控密钥、节点备份和 TLS 私钥均按秘密资料保管。

从上一节升级时保存的工具目录执行下列命令。升级时保留输出的备份 ID。主控回滚前先在当前版本停用本轮代理，核对节点状态已停止。若回滚后仍需要这些代理，应再次以相同版本和密钥恢复保存的数据库。

```bash
FMX_TOOLKIT=/opt/forwardmax-rollout/v2.3.320-https-proxy-rc.84eaeb05
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLKIT/scripts/forwardmax-delivery.sh" backup

read -rp '输入同一主控备份 ID ' BACKUP_ID
sudo bash "$FMX_TOOLKIT/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID"
sudo bash "$FMX_TOOLKIT/scripts/forwardmax-delivery.sh" status
```

测试 VPS 已在运行 Agent 时，可在维护窗口执行以下命令。备份保留现有 Agent 身份、组件和受限状态目录，Agent 升级从配置中的 HTTPS 面板拉取工件。确认面板已升级至 2.3.320。

```bash
sudo bash <<'NODE'
set -euo pipefail
umask 077
backup="$(mktemp -d /var/backups/forwardmax-node.XXXXXX)"
for component in forwardx-agent forwardx-runtime forwardx-fxp; do
  cp -aL "/usr/local/bin/$component" "$backup/$component"
done
state=()
for path in etc/forwardx/agent etc/forwardx-agent var/lib/forwardx-agent; do
  if [[ -d "/$path" ]]; then state+=("$path"); fi
done
tar -C / -czf "$backup/local-state.tar.gz" "${state[@]}"
(cd "$backup" && sha256sum forwardx-agent forwardx-runtime forwardx-fxp local-state.tar.gz > SHA256SUMS)
printf '节点备份 %s\n' "$backup"
fwxm agent upgrade
systemctl is-active forwardx-agent.service
NODE
```

用低版本 Agent 回退时，先让面板确认本轮代理停用或删除。按照现有 [节点工件校验和回退](DEPLOYMENT.md#systemd-测试节点升级与回滚) 使用上述同节点备份。正常版本回退保留现有身份。使用独立的主控加密密钥或不同证书目录时，先核对备份来源。需要恢复丢失的身份或证书时，安排该节点的维护窗口，校验备份并仅恢复到原节点。避免用旧节点状态覆盖停用或删除后的配置。长期备份及离线恢复见 [离线归档](OFFLINE_RECOVERY.md)。

## 验收边界

- Go 协议测试在独立 TLS 环境完成 HTTP 正向请求、HTTPS CONNECT、正确凭据、错误密码、匿名拒绝、禁止敏感地址、监听端口冲突及证书校验。ACME 测试由隔离 CA 完成真实 HTTP-01 验证、CSR 签发、完整链校验及新证书替换。
- GitHub Actions 专项由实际候选镜像运行面板、SQLite、Agent、代理进程和 Chromium。隔离 DNS 和 CA 提供可重复的结果。截图及 JSONL 证据随通过验收的候选版本发布，以对应提交的 CI 为准。
- Let's Encrypt 公网正式签发、真实 NAT 或端口映射以及指纹浏览器、手机软件兼容性需在授权独立 VPS 上验证。隔离网络的出站地址只是测试网地址。
