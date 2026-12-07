# Forwardmax v2.3.330 候选升级和回滚

候选 `v2.3.330-stability-rc.cd289cff` 对应源码 `cd289cff47e98c9b937b465e6a12f88c1bf1fabf`。主控镜像固定为 `ghcr.io/mingeven/forwardmax@sha256:1dd1e26f0e09e54c086ae885a262df52b3f2784d9fb55f341ca581512f9ee35a`。[Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.330-stability-rc.cd289cff) · [CI](https://github.com/mingeven/Forwardmax/actions/runs/47791732663)

本页用于授权测试环境。面板升级会备份并重启当前主控服务。节点升级可能影响已有连接，请安排维护窗口。先升级主控并验证，再选择测试节点升级。

## 已有 SQLite 主控一键升级

在已有 `/opt/forwardmax-lab` 实例运行。记录脚本输出的备份 ID。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.330-stability-rc.cd289cff
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/panel-release-upgrade.sh" -o panel-release-upgrade.sh
  printf '%s  panel-release-upgrade.sh\n' 628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1 | sha256sum -c -
  sudo bash panel-release-upgrade.sh "$tag" 65a6c50f16081f3dab91f29f581d1e3ea910368ced2316bf456d44a0e6082661
)
```

## 获取已校验的维护脚本

在安全的管理机器获取源码包并核对校验值。需访问 GitHub 的下载环节可在可达的管理机器完成，再将已校验的目录传至测试节点。以下命令在同一 Bash 会话中使用 `FMX_TOOLS`。

```bash
FMX_TOOLS=$(mktemp -d)
(
  set -euo pipefail
  umask 077
  cd "$FMX_TOOLS"
  tag=v2.3.330-stability-rc.cd289cff
  archive=forwardmax-source-2.3.330.tar.gz
  for file in SHA256SUMS forwardmax-release.json "$archive"; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
      "https://github.com/mingeven/Forwardmax/releases/download/$tag/$file" -o "$file"
  done
  printf '%s  SHA256SUMS\n' 65a6c50f16081f3dab91f29f581d1e3ea910368ced2316bf456d44a0e6082661 | sha256sum -c -
  for file in forwardmax-release.json "$archive"; do
    awk -v name="$file" '$2 == name {print; n++} END {if (n != 1) exit 1}' SHA256SUMS | sha256sum -c --strict -
  done
  tar -xzf "$archive" --strip-components=1 Forwardmax-2.3.330/scripts Forwardmax-2.3.330/deploy
  bash scripts/forwardmax-delivery.sh --candidate check "$FMX_TOOLS" 65a6c50f16081f3dab91f29f581d1e3ea910368ced2316bf456d44a0e6082661
)
```

## 现有 Agent 升级到 2.2.231

在已确认镜像摘要及域名的主控管理侧核对该实例生成的安装器摘要，然后在测试节点执行。面板生成的安装器与其访问域名绑定。Agent 2.2.230 可继续接入新面板并使用既有规则。若节点仍存在退役的 VLESS 或 HY2 配置，按上一版的维护流程确认撤销后再升级。 [上一版部署和节点备份](TARGETED_ROLLBACK_DEPLOYMENT.md)

```bash
read -rp '节点当前配置的 HTTPS 主控地址 ' HTTPS_PANEL
read -rp '在已核验的主控侧检查的 /api/agent/install.sh SHA-256 ' INSTALLER_SHA
sudo bash "$FMX_TOOLS/scripts/forwardmax-agent-delivery.sh" upgrade "$HTTPS_PANEL" 2.3.330 "$INSTALLER_SHA" && fwxm agent status
```

Agent 2.2.231 提供独立网卡采样、批量上报及强制 TCPing 重试修复。地址复制、监控返回导航、帮助、IP 地理定位、3D 地球及版本兼容展示只需更新主控。GOST 和 FXP 沿用既有版本。

## 备份与回滚

需要再次保存 SQLite 和当前镜像时执行以下备份。主控回滚会恢复备份时的数据库与配置，先处理升级后创建的规则并保留当前数据。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" backup
```

```bash
read -rp '此实例升级前的备份 ID ' BACKUP_ID
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID" &&
  sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" status
```

Agent 回滚使用该节点升级前的备份，按节点恢复流程校验并恢复二进制。数据库、节点身份及证书的恢复只用于对应的实例或节点。上一个候选版本及其摘要固定在旧版部署手册中。[节点备份及回滚命令](TARGETED_ROLLBACK_DEPLOYMENT.md#同一节点的备份与回滚)
