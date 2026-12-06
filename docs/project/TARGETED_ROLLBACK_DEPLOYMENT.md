# Forwardmax 2.3.329 候选部署和回滚

候选版本 v2.3.329-stability-rc.f643cd0c，源码 f643cd0c09b8d64c420257ad4733b82df45afcf5。

镜像 `ghcr.io/mingeven/forwardmax@sha256:58dcbdef6b34cc98cfff3ace02b6774ecec30376aaa114998000a11e63d36916`。本页只适用于获授权的测试环境。操作前留出节点维护窗口，Agent 重启会影响由它管理的节点连接。保持已存在的业务连接时，请等待所选节点进入维护窗口。

## 已用 SQLite 测试主控一键升级

在已有 /opt/forwardmax-lab 主控执行。脚本校验版本和镜像后备份，再升级当前 Compose 项目。保存输出的备份 ID。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.329-stability-rc.f643cd0c
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/panel-release-upgrade.sh" -o panel-release-upgrade.sh
  printf '%s  panel-release-upgrade.sh\n' 628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1 | sha256sum -c -
  sudo bash panel-release-upgrade.sh "$tag" 1f3c2bf8be8c0070ace7d263a31e288c5ee97b1fb07a8257578245404a9254e7
)
```

## 获取候选维护工具

在需要执行节点升级、面板备份或回滚的机器上运行。后续命令使用同一个 Bash 会话中的 FMX_TOOLS 路径。

```bash
FMX_TAG=v2.3.329-stability-rc.f643cd0c
FMX_SUMS=1f3c2bf8be8c0070ace7d263a31e288c5ee97b1fb07a8257578245404a9254e7
FMX_TOOLS=$(mktemp -d)
(
  set -euo pipefail
  umask 077
  cd "$FMX_TOOLS"
  archive=forwardmax-source-2.3.329.tar.gz
  for file in SHA256SUMS forwardmax-release.json "$archive"; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
      "https://github.com/mingeven/Forwardmax/releases/download/$FMX_TAG/$file" -o "$file"
  done
  printf '%s  SHA256SUMS\n' "$FMX_SUMS" | sha256sum -c -
  for file in forwardmax-release.json "$archive"; do
    awk -v file="$file" 'NF == 2 && $2 == file {print; count++} END {if (count != 1) exit 1}' SHA256SUMS |
      sha256sum -c --strict -
  done
  tar -xzf "$archive" --strip-components=1 "Forwardmax-2.3.329/scripts" "Forwardmax-2.3.329/deploy"
  bash scripts/forwardmax-delivery.sh --candidate check "$FMX_TOOLS" "$FMX_SUMS"
)
```

## 入口 Agent 升级

只升级主控可继续使用旧 Agent。含旧 VLESS 或 HY2 规则的主机需先等面板确认撤销，再安排 Agent 2.2.230 升级。FXP 维持 2.2.125，GOST Runtime 沿用原版本。主控按实际 HTTPS 域名生成安装器，使用已经核对的该安装器摘要。

```bash
read -rp '已配置的主控 HTTPS 地址 ' HTTPS_PANEL
read -rp '已审查的该主控安装脚本 SHA-256 ' INSTALLER_SHA
sudo bash "$FMX_TOOLS/scripts/forwardmax-agent-delivery.sh" upgrade "$HTTPS_PANEL" 2.3.329 "$INSTALLER_SHA"
fwxm agent status
```

## 主控手动备份

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" backup
```

## 主控回滚

面板回滚会使用备份中的旧镜像与数据。若需要恢复旧 VLESS 或 HY2，须一并恢复同一版本的节点状态和 Agent，并核对端口与 DNS。回滚面板会还原备份时的数据，请先停用升级后新增且回滚会移除的规则并等待 Agent 确认。备份 ID 取升级时脚本的输出。回滚会恢复当时的数据库，随后创建的变更需另行记录。

```bash
read -rp '本主控备份 ID ' BACKUP_ID
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID" &&
  sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" status
```

## 同一节点的备份与回滚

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


