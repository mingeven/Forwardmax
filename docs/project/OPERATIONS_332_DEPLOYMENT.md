# ForwardMax 2.3.332 安装、维护和迁移

## 版本选择

确认 Release 标记为候选且 CI 已通过。脚本用 GitHub 官方 HTTPS 发布记录核对目标提交与文件摘要，并按发布清单拉取固定 GHCR 镜像。省略版本时查找正式发布。当前部署若高于正式渠道版本，升级会拒绝降级。回滚使用同一实例的备份。

当前正式主控和已有 X-UI/Xray 的操作由项目所有者安排。先记下当前版本、旧镜像和备份保管位置。主控升级会短暂停止面板，生产业务验证和回滚仍需要维护窗口。

## 下载和校验

在新机或现有主控的 Bash 终端执行。填写已审核的候选标签和独立核对的 SHA256SUMS 摘要。这个目录仅放本次安装文件。

```bash
read -rp '候选发布标签 ' FMX_TAG
read -rp '该版本的 SHA256SUMS 摘要 ' FMX_SUMS
export FMX_TAG FMX_SUMS
FMX_BOOTSTRAP=$(mktemp -d)
export FMX_BOOTSTRAP
(
  set -euo pipefail
  umask 077
  cd "$FMX_BOOTSTRAP"
  [[ "$FMX_TAG" =~ ^v2\.3\.332-ops-rc\.[a-f0-9]{8}$ ]]
  [[ "$FMX_SUMS" =~ ^[a-f0-9]{64}$ ]]
  for name in SHA256SUMS forwardmax.sh; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 2 \
      "https://github.com/mingeven/Forwardmax/releases/download/$FMX_TAG/$name" -o "$name"
  done
  printf '%s  SHA256SUMS\n' "$FMX_SUMS" | sha256sum -c --strict
  awk '$2=="forwardmax.sh" {print; n++} END{if(n!=1) exit 1}' SHA256SUMS | sha256sum -c --strict
  bash ./forwardmax.sh check --version "$FMX_TAG" --checksum "$FMX_SUMS"
  touch .verified
)
```

## 主控安装和升级

全新 Standalone。用自己的域名和两个 IPv4 替换例子。第一个是本机监听 IPv4，第二个是管理员浏览器的公网出口 IPv4。已有 Caddy 或 Nginx 的服务器应增加 `--mode shared --port 9810`。共享模式只生成独立站点配置，按输出接入已有代理。证书或健康检查失败会报告为待修复。

```bash
test -f "$FMX_BOOTSTRAP/.verified" && sudo bash "$FMX_BOOTSTRAP/forwardmax.sh" install \
  --version "$FMX_TAG" --checksum "$FMX_SUMS" panel.example.com 192.0.2.10 198.51.100.20
```

已有 `/opt/forwardmax-lab` 主控，升级沿用之前的域名、端口、数据和回环设置。记下输出的原版本备份编号。

```bash
test -f "$FMX_BOOTSTRAP/.verified" && sudo bash "$FMX_BOOTSTRAP/forwardmax.sh" upgrade \
  --version "$FMX_TAG" --checksum "$FMX_SUMS"
sudo forwardmax status
```

程序健康后，从批准的 IPv4 访问 HTTPS。新装选择 SQLite 并建立管理员。只保留管理 IP 时无需再操作。确需公开登录页时，先核对账号安全，再执行 `sudo forwardmax open`。升级只需在计划版本与节点实际版本确有差异时考虑升级节点。2.3.332 对应 Agent 2.2.232、GOST Runtime 3.2.6-forwardx.2、FXP 2.2.125。已有 Agent 2.2.232 继续使用。

## 管理命令

```bash
sudo forwardmax status
sudo forwardmax logs
sudo forwardmax preflight
sudo forwardmax cleanup
# 查看清理列表后，按需执行
# sudo forwardmax cleanup --apply
```

维护入口从任意目录运行。`restart` 仅重启主控容器。`cleanup` 只处理工具识别的逾期临时目录。完整备份、有效回滚镜像、证书与其他项目不在清理范围内。副本保留计划由管理员按照业务恢复需求决定。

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
2. 在目标服务器运行上方安装命令，在域名、两个 IPv4 和其他参数后追加 `--prepare-restore`。域名使用旧主控域名，绑定 IPv4 和管理员 IP 用新环境的值。此步骤只启动内部主控，跳过公网证书申请。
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
