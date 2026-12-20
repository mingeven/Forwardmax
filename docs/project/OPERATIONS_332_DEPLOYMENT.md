# ForwardMax 2.3.332 安装、维护和迁移

## 版本选择

本指南锁定 [v2.3.332-ops-rc.1a7530e1](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.332-ops-rc.1a7530e1)，源码为 `1a7530e1750c8a41bf6856b858050522e13409c2`。脚本用 GitHub 官方 HTTPS 发布记录核对目标提交与文件摘要，并按发布清单拉取固定 GHCR 镜像。省略版本时查找正式发布。当前部署若高于正式渠道版本，升级会拒绝降级。回滚使用同一实例的备份。[CI 验收与发布](https://github.com/mingeven/Forwardmax/actions/runs/50593500835)

当前正式主控和已有 X-UI/Xray 的操作由项目所有者安排。先记下当前版本、旧镜像和备份保管位置。主控升级会短暂停止面板，生产业务验证和回滚仍需要维护窗口。

## 主控一键安装

在新机的 Bash 终端整段执行。输入面板域名、本机要监听的 IPv4、管理员浏览器的公网出口 IPv4。已有 Caddy 或 Nginx 的服务器选择 `shared`，默认回环端口为 9810。首次安装的 HTTPS 检查可能提示待接入。按脚本输出把独立站点配置接入已有代理，再执行 `sudo forwardmax status` 验证。准备异机恢复时，在最后一项输入 `restore`，恢复完成后另行执行 `activate`。

```bash
(
  set -euo pipefail
  umask 077
  read -rp '主控域名 ' domain
  read -rp '本机监听 IPv4 ' bind_ip
  read -rp '管理员浏览器的出口 IPv4 ' admin_ip
  read -rp '部署模式 [standalone/shared]，回车选 standalone ' mode
  args=(--mode "${mode:-standalone}")
  if [[ ${mode:-standalone} == shared ]]; then
    read -rp '反向代理回环端口，回车选 9810 ' port
    args+=(--port "${port:-9810}")
  fi
  read -rp '恢复备份填 restore，常规安装直接回车 ' purpose
  case "$purpose" in
    '') ;;
    restore) args+=(--prepare-restore) ;;
    *) printf '无效的安装用途。\n' >&2; exit 1 ;;
  esac
  tag='v2.3.332-ops-rc.1a7530e1'
  sums='13f29aa479f234b486193e8be573153f11b3f5024210fa6e3c0b817c6f2c6f67'
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/forwardmax.sh" -o forwardmax.sh
  printf '%s  forwardmax.sh\n' 'bec928c9ccd6d1997a812cbed7ae8814a4b1278c70a96813c64c72ba606c9b0a' | sha256sum --strict --check
  sudo bash ./forwardmax.sh install --version "$tag" --checksum "$sums" \
    "$domain" "$bind_ip" "$admin_ip" "${args[@]}"
  sudo forwardmax status
)
```

## 主控一键升级

已有 `/opt/forwardmax-lab` 主控，可一次复制下面的命令。升级沿用之前的域名、端口、数据和回环设置。记下输出的原版本备份编号。

```bash
(
  set -euo pipefail
  umask 077
  tag='v2.3.332-ops-rc.1a7530e1'
  sums='13f29aa479f234b486193e8be573153f11b3f5024210fa6e3c0b817c6f2c6f67'
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/forwardmax.sh" -o forwardmax.sh
  printf '%s  forwardmax.sh\n' 'bec928c9ccd6d1997a812cbed7ae8814a4b1278c70a96813c64c72ba606c9b0a' | sha256sum --strict --check
  sudo bash ./forwardmax.sh upgrade --version "$tag" --checksum "$sums"
  sudo forwardmax status
)
```

程序健康后，从批准的 IPv4 访问 HTTPS。新装选择 SQLite 并建立管理员。只保留管理 IP 时无需再操作。确需公开登录页时，先核对账号安全，再执行 `sudo forwardmax open`。2.3.332 对应 Agent 2.2.232、GOST Runtime 3.2.6-forwardx.2、FXP 2.2.125。已有 Agent 2.2.232 继续使用。旧 Agent 须按实际用途选版本，主机额度依赖 Agent 2.2.231 起提供的网卡样本，受管 nftables 和 iptables 的新规则需要 2.2.232。

## 管理命令

```bash
sudo forwardmax status
sudo forwardmax logs
sudo forwardmax preflight
sudo forwardmax cleanup
# 查看清理列表后，按需执行
# sudo forwardmax cleanup --apply
```

维护入口从任意目录运行。`restart` 仅重启主控容器。`cleanup` 只处理工具识别的逾期临时目录。完整备份、有效回滚镜像、证书与其他项目不在清理范围内。过期备份与旧镜像的保留和回收由管理员处理。卸载用 `sudo forwardmax uninstall`，共享反向代理实例先移除该实例的站点配置，再用 `sudo forwardmax uninstall --proxy-detached`。卸载保留实例的数据、配置和证书。

## SQLite 备份与原机回滚

```bash
sudo forwardmax backup
read -rp '本机备份编号 ' FMX_BACKUP_ID
sudo forwardmax rollback "$FMX_BACKUP_ID"
sudo forwardmax status
```

备份含数据库、账号、Agent 身份、HTTPS Proxy 凭据、定位和额度、监控历史、配置和镜像归档。把它作为密钥材料离线加密保管，并把输出的 SHA256SUMS 摘要记录在另一个可信位置。Caddy 证书由目标服务器重新签发或按既有反向代理的恢复方案配置。外部数据库物理备份另用 MySQL/PostgreSQL 原生工具。

## 异机恢复和灾难恢复

1. 原机可用时执行 `sudo forwardmax backup --handover`。保存完整备份目录及独立校验摘要，并保持旧主控离线。原机丢失时直接使用已校验的离线副本。
2. 在目标服务器运行上方安装命令，最后一项输入 `restore`。域名使用旧主控域名，绑定 IPv4 和管理员 IP 用新环境的值。此步骤只启动内部主控，跳过公网证书申请。
3. 经受控加密渠道把整个编号目录复制到新主控 `/opt/forwardmax-lab/backups/`。目录权限 700，文件权限 600，所有者 root。保留原有文件名。
4. 执行下方恢复。检查目标日志及数据库健康。将原域名的 A 记录切到新主控。共享模式先把目标站点接入新主控回环端口，再执行 activate 校验站点 HTTPS。
5. 通过管理员 IPv4 登录，核对规则、凭据、额度和定位配置。Agent 保留原身份。验证在线、实时统计和隔离测试规则后再撤销访问限制。

```bash
read -rp '备份编号 ' FMX_BACKUP_ID
read -rp '独立保存的备份 SHA256SUMS 摘要 ' FMX_BACKUP_SUM
sudo forwardmax restore "$FMX_BACKUP_ID" "$FMX_BACKUP_SUM" --source-offline
sudo forwardmax status
# 更新 A 记录，且独立站点配置已生效后执行
sudo forwardmax activate
sudo forwardmax status
```

迁移出错时先保持新主控离线，如需回到旧主控，停掉新实例并将 A 记录改回旧地址，再启动旧主控。两套主控不得同时管理同一批 Agent。完整现场迁移证据单独记录在验收报告中。
