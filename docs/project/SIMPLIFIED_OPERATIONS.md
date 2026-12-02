# Forwardmax 简化版部署与验收

以 `release/panel-help` 的 `35685d7` 为开发起点。新版继续使用现有主机管理、链路管理和转发规则。日常多出口使用原生出口组。核心运行时版本仍为 Agent `v2.2.223` 和 ForwardX FXP `v2.2.125`。已使用这两个版本的节点可以先保留现有二进制，旧版节点升级应安排维护窗口。

## 现有主控升级

以下命令适用于 `/opt/forwardmax-lab` 的 SQLite 主控，固定升级至 `v2.3.318-simple-rc.e8ae3fba`。整块命令在主控终端运行。保留输出的升级前备份 ID。升级期间面板会短暂离线。
如果实例已启用高级公网出口执行，先确认入口拥有可用的静态路径，再按公网灰度手册停用并验证新 TCP 走静态路径。保留原有授权覆盖的实例在升级后仍会续发原策略，现有授权不会因隐藏菜单而撤销。旧入口在 `/smart-balancing/policy`。移除覆盖前核对对应节点的实际策略。[公网灰度和紧急回退](PUBLIC_EXIT_ROLLOUT.md#紧急停止与版本回滚)

```bash
sudo bash <<'FMX_UPGRADE'
set -euo pipefail
umask 077
tag=v2.3.318-simple-rc.e8ae3fba
version=2.3.318
sums=5b2744a2fdaa21f5d5dab07d193cb36d05110026f17565a68913d0580f47c437
source_sha=e8ae3fba6a3f11768bf2488687d5a99f8dcd6371
image=ghcr.io/mingeven/forwardmax@sha256:31ee2c7c16849f2b3afd1a46c4eca1f4b8e63809afe65258ae90f8f7767b8e12
toolkit=/opt/forwardmax-rollout/2.3.318-simple
[[ -f /opt/forwardmax-lab/lab.env ]]
command -v jq >/dev/null
work=$(mktemp -d /var/tmp/forwardmax-simple.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
archive=forwardmax-source-$version.tar.gz
base=https://github.com/mingeven/Forwardmax/releases/download/$tag
for file in SHA256SUMS forwardmax-release.json "$archive"; do
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 "$base/$file" -o "$file"
done
printf '%s  SHA256SUMS\n' "$sums" | sha256sum -c -
for file in forwardmax-release.json "$archive"; do
  awk -v name="$file" '$2==name {print; n++} END {if(n!=1) exit 1}' SHA256SUMS | sha256sum -c --strict -
done
jq -e --arg version "$version" --arg sha "$source_sha" --arg image "$image" \
  '.channel=="test" and .panel_version==$version and .source_sha==$sha and .image==$image' forwardmax-release.json
install -d -m 0755 "$toolkit"
tar -xzf "$archive" --strip-components=1 -C "$toolkit" "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
bash "$toolkit/scripts/forwardmax-delivery.sh" --candidate upgrade "$work" "$sums"
FMX_UPGRADE
```

升级器校验清单后以原 Compose 工程升级。共享代理继续使用该实例原有的回环端口和令牌，升级前允许管理员访问的状态会恢复。初始化完成后，其他 IPv4 的节点即可下载脚本，并通过独立的 Agent 认证接入。管理员页面继续使用原准入策略。管理页面使用 HTTPS 与 A 记录。

## 安装入口或出口及升级节点

- **入口** 在主机管理复制新主机的自动发现命令，在入口终端执行。等待主机状态变为在线，完成接入后可关闭普通自动发现。
- **单台固定出口** 可以使用同样的普通主机接入方式。创建 ForwardX V1 隧道时，选择固定入口与这台出口。
- **多台出口** 在链路管理的「出口组」新增并启用一组，可以从零成员开始，默认轮询。登录已升级的 HTTPS 面板，点击组操作中的「复制部署命令」。把同一条命令分别交给各新出口的节点管理员。每台机器均有独立身份。选择这个出口组创建隧道，再为隧道建立 TCP 转发规则。组已存在的主机用编辑成员方式加入。
- **已有节点升级** 只有需要更换旧版二进制时才执行。在节点维护窗口从已审核的 HTTPS 面板下载脚本，校验发布审批记录中的脚本哈希再运行。已经运行的规则可能在节点维护时受影响。

```bash
(
  set -euo pipefail
  read -rp '已升级的 HTTPS 面板地址 ' PANEL
  read -rp '从已审核面板获得的 install.sh SHA-256 ' INSTALLER_SHA
  [[ "$PANEL" == https://* && "$INSTALLER_SHA" =~ ^[a-f0-9]{64}$ ]]
  installer=$(mktemp)
  trap 'rm -f -- "$installer"' EXIT
  curl -q -4fsS --proto '=https' "${PANEL%/}/api/agent/install.sh" -o "$installer"
  printf '%s  %s\n' "$INSTALLER_SHA" "$installer" | sha256sum -c -
  sudo env PANEL_URL="${PANEL%/}" FORWARDX_AGENT_RELEASE_VERSION=2.3.318 bash "$installer" upgrade
  sudo fwxm agent status
)
```

## 备份及回滚

上方命令把校验过的工具保存在 `/opt/forwardmax-rollout/2.3.318-simple`。执行备份或回滚会短暂停止主控。备份目录为 `/opt/forwardmax-lab/backups`，包含敏感配置，应限制访问。回滚恢复该备份中的 SQLite 和镜像，备份后的写入应先另存。使用旧版本恢复时，IPv4 准入恢复为管理员来源，按该旧版部署手册核对节点重连。

```bash
FMX_WORK=/opt/forwardmax-rollout/2.3.318-simple
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_WORK/scripts/forwardmax-delivery.sh" backup

read -rp '同一主控的备份 ID ' BACKUP_ID
sudo bash "$FMX_WORK/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID"
sudo bash "$FMX_WORK/scripts/forwardmax-delivery.sh" status
```

节点使用同一台机器的受限备份，具体步骤见内置帮助的「系统维护」。已有规则的非 GOST 工具和统计口径沿用原配置。

## 动态扩容和试运行

- 循环新建测试客户端连接，按目标端看到的来源 IPv4 检查轮询。长期保持一条通过健康出口的 TCP，再在隔离环境测试其他成员失效和恢复。
- 给新出口安装同组命令，新建隧道会读取新成员。现有启用中的隧道保持原来的成员和运行配置。需要扩容时，在维护窗口进入「链路管理 → 隧道」，打开原隧道并重新选择出口组后保存，用测试连接核对出口。原生 FXP V1 热加入试验中，入口收到了第三个端点，但替换同一条规则的监听器时已有 TCP 关闭。本版因此只自动更新停用中的隧道。 [失败用例及入口日志](https://github.com/mingeven/Forwardmax/actions/runs/46582423244/job/142421164168)
- 主机管理的卡片和列表读取业务网卡入向、出向 Mbps。详情按需加载。转发监控按规则提供实时和历史数据，缺少实际出口或质量证据时显示未知。
- 保持 IPv4 A 记录和 IPv4 业务地址。普通 TCP 的自身出口故障后由客户端重连。用授权受控流量先完成小流量验收，再接入实际业务。

## 候选版实测

GitHub Actions 使用同一源码提交的 Linux 原生 AMD64、ARM64 工件。校验通过的内容包括 Git 标签、镜像索引、源码归档、工具脚本、双架构 SBOM、测试记录和截图。[CI](https://github.com/mingeven/Forwardmax/actions/runs/46658779718) · [候选版](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.318-simple-rc.e8ae3fba) · [清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.318-simple-rc.e8ae3fba/SHA256SUMS)

| 项目 | IPv4 隔离环境结果 |
| --- | --- |
| HTTPS 准入 | 初始化前外部节点请求返回 403。初始化后脚本返回 200，外部来源仍无法访问管理员页面。 |
| 独立节点安装 | 独立入口和出口执行真实安装脚本，使用独立凭据注册并上线。 |
| GOST 和 FXP | GOST 直转和固定双机 FXP V1 分别完成 TCP 收发。 |
| 原生轮询与扩容 | 目标端看到两个不同出口。第三台自动归组，新隧道使用三个出口，原隧道保留两个出口和同一条健康 TCP。 |
| 原生故障避让 | 停掉一个出口后，原隧道经存活出口接收新连接，三出口隧道经另外两个健康出口接收新连接。原健康 TCP 持续收发。 |
| 实际计量 | 样本中业务网卡入向、出向为 1.333、1.354 Mbps，单条规则双向各约 0.655 Mbps。网卡计量涵盖接口上的所有流量，规则计量只涵盖该规则。 |
| 安装器及回滚 | 本地验证共享 Caddy 准入、SysV 启停、备份校验、恢复和代理模板失败回退。实际 VPS 的就地升级和重连时间待现场验证。 |

[原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.318-simple-rc.e8ae3fba/native-operations.jsonl) · [原生出口组截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.318-simple-rc.e8ae3fba/native-exit-group.png) · [主机 Mbps 截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.318-simple-rc.e8ae3fba/host-live-mbps.png) · [转发监控截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.318-simple-rc.e8ae3fba/rule-live-monitoring.png)

## 收尾版本操作入口

v2.3.319 的主控及节点命令、实际验收数据和截图见 [收尾候选版操作与验收](FINISHING_RELEASE.md)。上文命令继续对应历史 v2.3.318 候选版。国内入口的安装、管理代理和 Po0 配置见 [国内入口与 Po0 接入](PO0_ENTRY.md)。迁移下载源、离线导入和同实例回滚见 [长期归档与离线恢复](OFFLINE_RECOVERY.md)。
