# Forwardmax 2.3.319 候选版操作与验收

- 发布标签 `v2.3.319-simple-rc.68f933f7` 和源码 `68f933f7fa9e462558f8babb22670f44dc71d8f4`。 [候选工件](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.319-simple-rc.68f933f7) · [CI](https://github.com/mingeven/Forwardmax/actions/runs/46890611657)
- 镜像 `ghcr.io/mingeven/forwardmax@sha256:37c86562c6bc6c5be60ccf10e2c4782dfbd9e2a087099241ab93e4a89c98cf25`。CI 使用两种原生 Linux 架构构建，核对清单、OCI 配置摘要及源码标签。 [发布清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/forwardmax-release.json) · [SHA256SUMS](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/SHA256SUMS)
- Chromium 执行普通端口转发保存、旧 Realm 资源编辑及旧 iptables 规则原位保存。新资源为 GOST、限速 0、倍率 1 且两端 PROXY 关闭。旧 Realm 限速、倍率及 PROXY 保持原值，旧 iptables 规则保留原入口和停用状态。固定出口、轮询及主备提示均已核对。 [端口转发表单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/port-forward-default.png) · [隧道策略](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/tunnel-strategy.png)
- GOST 路径完成独立 IPv4 TCP 实际收发，规则无需业务绑定即进入监控。短程样本为入向 5.760 Mbps、出向 5.760 Mbps，状态为 `fresh`。私网 FXP V1 的实际样本为入向 5.760 Mbps、出向 5.760 Mbps。 [转发监控](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/rule-live-monitoring.png)
- Debian AMD64 容器禁用直连外网，主控外层 HTTPS 对入口的直连请求返回 403。代理可访问已初始化主控的节点入口。完成 v2.3.318 到 v2.3.319 的主控 SQLite 和 Agent 工件升级、v2.3.319 新入口注册、升级前后同一身份核对，以及升级后的两次独立认证请求，后两次请求间隔 4.44 秒。模拟缺少 FXP 时升级停止，旧组件与服务状态保留。面板核对了两种架构的三类工件端点。 [原始验收记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/native-operations.jsonl)
- 共享反代在初始化后开放 Agent 路径，管理员页面继续走原访问限制。旧规则及监控业务绑定通过实际 SQLite 升级保留。界面和权限检查通过。 [帮助桌面版](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/help-desktop.png) · [深色](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/help-dark.png) · [移动端](https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7/help-mobile.png)

隔离网络验证了私网 IPv4 路由和内核选择源地址。Po0 官方 Wiki 在本次云环境返回 403。购买交付、NY 挂载要求、实际线路端口和真实广州至香港路径须另行核验。 [Po0 专项教程](PO0_ENTRY.md)

## 为现有 SQLite 主控升级并保留运维工具

在已有 `/opt/forwardmax-lab` 的主控终端执行整块命令。脚本先校验候选清单、源码和已审镜像。复制输出的升级前备份 ID。面板在更换镜像时会短暂离线。

```bash
sudo bash <<'FMX'
set -euo pipefail
umask 077
toolkit=/opt/forwardmax-rollout/v2.3.319-simple-rc.68f933f7
version=2.3.319
manifest_sha=935b4a8c8358accff3d991599053cb862db0dd4f7ce0e252ac9cd94daec0b8c3
base=https://github.com/mingeven/Forwardmax/releases/download/v2.3.319-simple-rc.68f933f7
[[ -f /opt/forwardmax-lab/lab.env ]]
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
archive=forwardmax-source-$version.tar.gz
for file in SHA256SUMS forwardmax-release.json "$archive"; do
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 "$base/$file" -o "$file"
done
printf '%s  SHA256SUMS\n' "$manifest_sha" | sha256sum -c --strict -
for file in forwardmax-release.json "$archive"; do
  awk -v name="$file" '$2==name {print; n++} END {if (n!=1) exit 1}' SHA256SUMS | sha256sum -c --strict -
done
jq -e --arg source 68f933f7fa9e462558f8babb22670f44dc71d8f4 --arg image ghcr.io/mingeven/forwardmax@sha256:37c86562c6bc6c5be60ccf10e2c4782dfbd9e2a087099241ab93e4a89c98cf25 \
  '.source_sha==$source and .image==$image and .panel_version=="2.3.319" and .channel=="test"' forwardmax-release.json
install -d -m 0755 "$toolkit"
tar -xzf "$archive" --strip-components=1 -C "$toolkit" "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
bash "$toolkit/scripts/forwardmax-delivery.sh" --candidate upgrade "$work" "$manifest_sha"
FMX
```

## 手动备份或回滚同一个主控

执行升级后，可以从保存的工具目录另外备份。回滚恢复该 ID 对应的数据库和镜像。两项操作都应在主控维护窗口执行。备份包含敏感资料，存于 `/opt/forwardmax-lab/backups`。

```bash
FMX_WORK=/opt/forwardmax-rollout/v2.3.319-simple-rc.68f933f7
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_WORK/scripts/forwardmax-delivery.sh" backup

read -rp '输入同一主控的备份 ID ' BACKUP_ID
sudo bash "$FMX_WORK/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID"
sudo bash "$FMX_WORK/scripts/forwardmax-delivery.sh" status
```

## 节点与独立归档

现有运行 Agent 2.2.223、FXP 2.2.125 和 GOST Runtime 3.2.6-forwardx.2 的节点可只升级主控。本版保留这些组件版本。新节点用主控「主机管理」的接入命令，多个新出口用「链路管理 → 出口组 → 复制部署命令」。需要节点升级时，在维护窗口使用当前工具和已审核的面板安装脚本 SHA256。国内入口的管理代理可以在升降级时从原节点配置继续读取。

```bash
read -rp '已审核的 HTTPS 主控地址 ' PANEL_URL
read -rp '该主控 install.sh 的审核 SHA256 ' INSTALLER_SHA
sudo bash ./scripts/forwardmax-agent-delivery.sh upgrade "$PANEL_URL" 2.3.319 "$INSTALLER_SHA"
sudo fwxm agent status
```

完整 Git 历史、双架构镜像、Caddy 与数据库恢复和自管下载源见 [离线归档](OFFLINE_RECOVERY.md)。升级也可下载单独的 `panel-release-upgrade.sh`，校验脚本摘要 `628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1` 后给它传入标签 `v2.3.319-simple-rc.68f933f7` 及清单摘要 `935b4a8c8358accff3d991599053cb862db0dd4f7ce0e252ac9cd94daec0b8c3`。
