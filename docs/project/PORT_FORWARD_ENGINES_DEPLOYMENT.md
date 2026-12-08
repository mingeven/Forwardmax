# Forwardmax v2.3.331 候选升级与回滚

发布标签 `v2.3.331-port-engines-rc.23cc5339`，源码 `23cc533979b34e03520d973e27650e8aa6a51acd`。固定镜像为 `ghcr.io/mingeven/forwardmax@sha256:68fa36b2c3f17ff8b281d708b2f8cc75c4e94f5bbb1d43f509d09e10960b957f`。主控 2.3.331，Agent 2.2.232，GOST Runtime 3.2.6-forwardx.2，FXP 2.2.125。既有 Agent 2.2.231 和 2.2.230 保留兼容。新增受管 nftables 和 iptables 规则要求 Agent 2.2.232。[候选工件](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.331-port-engines-rc.23cc5339) · [验收与工具对照](PORT_FORWARD_ENGINES.md)

升级主控前保留可用备份。节点升级、回滚及沿用原业务端口请安排维护窗口。

## 主控一键升级

适用于现有 `/opt/forwardmax-lab` 安装器实例。脚本备份数据、配置及回退镜像，升级后检查 HTTPS 并显示状态。请记录输出的备份 ID。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.331-port-engines-rc.23cc5339
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/panel-release-upgrade.sh" -o panel-release-upgrade.sh
  printf '%s  panel-release-upgrade.sh\n' 628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1 | sha256sum -c -
  sudo bash panel-release-upgrade.sh "$tag" 5b3129164ff594a18f7c3f5e9f80beecb5fed3dd19954544c47207b2fecbf848
)
```

## Agent 一键升级

主控升级后，在可信管理机通过该主控的 HTTPS 地址取得安装脚本摘要。不同主控的嵌入配置可能不同，使用该实例的实际值。

```bash
(
  set -euo pipefail
  read -rp '已核验的 HTTPS 主控地址 ' panel
  curl -q -4fsS --proto '=https' "${panel%/}/api/agent/install.sh" | sha256sum
)
```

在测试节点执行以下命令。输入节点当前配置中的 HTTPS 主控地址及上一步核验的摘要。管理代理仍按节点现有配置读取。国内节点无法直接访问 GitHub 时，在可访问的管理机下载并校验脚本后，安全传送 `forwardmax-agent-delivery.sh` 和 `agent-proxy.sh` 到同一目录，再执行最后一行。

```bash
(
  set -euo pipefail
  umask 077
  read -rp '该节点当前配置的 HTTPS 主控地址 ' panel
  read -rp '该主控安装脚本的 SHA-256 ' installer_sha
  tag=v2.3.331-port-engines-rc.23cc5339
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  for file in SHA256SUMS forwardmax-agent-delivery.sh agent-proxy.sh; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
      "https://github.com/mingeven/Forwardmax/releases/download/$tag/$file" -o "$file"
  done
  printf '%s  SHA256SUMS\n' 5b3129164ff594a18f7c3f5e9f80beecb5fed3dd19954544c47207b2fecbf848 | sha256sum -c -
  for file in forwardmax-agent-delivery.sh agent-proxy.sh; do
    awk -v name="$file" 'NF == 2 && $2 == name {print; n++} END {if (n != 1) exit 1}' SHA256SUMS | sha256sum -c --strict -
  done
  sudo bash forwardmax-agent-delivery.sh upgrade "$panel" 2.3.331 "$installer_sha"
)
```

## 主控备份和回滚

在主控的同一个 Bash 会话中准备已校验的维护脚本。

```bash
FMX_TOOLS=$(mktemp -d)
(
  set -euo pipefail
  umask 077
  cd "$FMX_TOOLS"
  tag=v2.3.331-port-engines-rc.23cc5339
  archive=forwardmax-source-2.3.331.tar.gz
  for file in SHA256SUMS "$archive"; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
      "https://github.com/mingeven/Forwardmax/releases/download/$tag/$file" -o "$file"
  done
  printf '%s  SHA256SUMS\n' 5b3129164ff594a18f7c3f5e9f80beecb5fed3dd19954544c47207b2fecbf848 | sha256sum -c -
  awk -v name="$archive" 'NF == 2 && $2 == name {print; n++} END {if (n != 1) exit 1}' SHA256SUMS | sha256sum -c --strict -
  tar -xzf "$archive" --strip-components=1 Forwardmax-2.3.331/scripts Forwardmax-2.3.331/deploy
)
```

备份 SQLite、主控配置及回退镜像。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" backup
```

回滚会恢复该备份时的数据库和配置。执行前另行保存升级后的变更。

```bash
read -rp '该实例升级前的备份 ID ' backup_id
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" rollback "$backup_id" &&
  sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" status
```

## Agent 备份和回滚

先在维护窗口备份当前节点的运行组件和状态。备份结束后 Agent 自动恢复。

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

仅回退版本时，使用同一节点升级前的备份。该操作保留当前节点身份及状态。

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

[节点身份或状态丢失时的恢复命令](TARGETED_ROLLBACK_DEPLOYMENT.md#同一节点的备份与回滚)
