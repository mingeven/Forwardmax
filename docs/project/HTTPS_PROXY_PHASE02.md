# HTTPS 代理 Phase 02

基线为候选版 `v2.3.321-v2rayn-rc.77310fb3` 和分支交接提交 `85d9ba8`。开发分支为 `feature/https-proxy-phase02`。本阶段面板 `2.3.322`，新增用量采集使用 Agent `2.2.225`。Agent `2.2.224` 仍可运行和管理 HTTPS 代理，其用量显示暂不支持或未上报。普通转发节点无需升级。FXP `2.2.125` 和 GOST Runtime 保持原版。

## 自定义域名

先在「主机管理」接入 VPS 并确认 Agent 在线。添加仅 DNS 解析的 A 记录指向 VPS 公网 IPv4，移除该域名的 AAAA。在「HTTPS 代理 → 创建代理」选主机、完整域名和实际端口。先点「检测配置」，再提交创建。ACME 验证需要可用的 TCP 80 或 443。代理运行后可沿用标准 HTTPS 链接、v2rayN 专用链接和分字段复制。

## 通过 Cloudflare 管理平台公共域名

1. 在 Cloudflare 对应 Zone 创建 API Token，给该 Zone 的 **Zone / Zone / Read**、**Zone / DNS / Edit**。记录 Zone ID。Token 仅输入面板凭据框。
2. 用初始超级管理员登录 HTTPS 面板，打开「HTTPS 代理 → 公共域名与授权」。输入如 `proxy.example.com` 的范围、Zone ID 及 Token，启用并保存。可以添加多项。连接测试验证 Zone 可访问、已激活、范围正确且可读取 DNS。DNS 写权限在实际新增记录时验证。
3. 需要委派时启用指定已有管理员的授权。原有用户后台仍按自己的规则管理角色，普通账户不能获得该权限。提交账号的 role 与授权在服务端核对。
4. 在「创建代理」选平台公共域名和主机，填写如 `poland01` 的前缀。该范围下只分配直属子域，预览为 `poland01.proxy.example.com`。启用后可另加不同的范围。已经保存的范围和 Zone 固定，可停用或轮换它的 Token。
5. 面板先持久化域名、宿主和端口的占用，再创建 DNS Only A 记录并保存记录 ID。等待 A 生效后复用原有端口检查、ACME 和代理验证。冲突或认证失败可在详情查看原因，处理后点「重试域名处理」。
6. 停用代理保留 DNS。删除后先等 Agent 确认服务清理，再核对记录 ID、名称、类型、值、管理标记与 DNS Only 状态，安全删除。已存在的外部记录会阻止部署。撤销权限或停用域名范围时，已运行代理继续服务。保留原 Zone 可用的 Token，直到待清理记录处理完毕。

## 统计与检测口径

- 入向为客户端交给代理向目标转发的数据。出向为代理返回给客户端的数据。CONNECT 计入隧道的应用数据字节，其中可包含目标侧 TLS 负载及其开销。普通 HTTP 计入请求和响应体。实际 CONNECT 自检也会产生少量已转发字节。统计范围排除外层代理 TLS、认证失败响应、主机网卡总量和服务商额外计费开销。
- 以既有面板计费时区 Asia/Shanghai 分日。从新版采集上线开始计量。每节点、每代理独立存储累计量及当日明细，每分钟借用认证心跳上报。Agent 离线期间继续在本机计量，重连后补报累计量及近 62 日分日数据。面板按资源和计数器世代取高水位，重复或乱序上报不重复累计。
- 节点正常关闭代理会保存本地台账。台账通常每 5 秒落盘，强制终止或断电可能损失最后一个未落盘窗口。已有汇总会保留。仪表显示上次上报时间及缺失状态。
- 主控面向已纳管主机的登记公网 IPv4 和代理端口执行 TCP 和 TLS 检测。面板约每 5 分钟检查 TCP，TLS 和使用固定目标的实际代理请求频率更低。检测队列有并发上限，长队列下可能延后。
- 在「主机管理 → 服务管理」创建 TCPing 服务，目标填代理公网 IPv4 与端口，执行范围仅指定一台独立、经授权的国内主机。建议间隔 300 秒。在对应代理详情由初始超级管理员选「国内观测点」绑定。已有直播入口无需参与。结果显示观测点及时间，探针离线、未检测和访问异常分别显示。单次失败不判定访问受限原因。

## SMTP

先打开「系统设置 → 邮箱设置」，选择邮件服务商支持的 TLS 模式并保存，通过「发送测试」确认。初始超级管理员在同页「主机运维邮件」填写明确授权的收件地址，可用逗号分隔。随后在「主机管理 → 编辑主机 → 其他配置」设置原有停止日期、到期提前天数、套餐及剩余比例，分别开启两项「邮件」开关。机器人设置不受影响。

邮件约每 5 分钟巡检。收到 SMTP 接受响应后，同一主机、周期、提醒类型、渠道及收件人不会再次发送。流量事件还区分阈值。明确的 SMTP 临时拒绝有限重试。系统遇到送达状态不明的连接中断会保存原发送占用，避免重复投递。面板日志可按 `HostEmail` 搜索固定失败码和尝试次数。

## 备份与回退

主控维护使用既有 `/opt/forwardmax-lab` SQLite 升级流程。保留脚本输出的备份 ID，并保护 SQLite、节点台账、主控加密密钥及节点证书。要回到 Phase 01，先由当前面板删除计划撤销的公共域名代理并核对 DNS 清理，否则回退后的数据库不会跟踪在本阶段新增的 Cloudflare 记录。

在校验过的源码工具目录执行维护命令。常规回退不覆盖生产凭据。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash scripts/forwardmax-delivery.sh backup
read -rp '同一主控的备份 ID ' BACKUP_ID
sudo bash scripts/forwardmax-delivery.sh rollback "$BACKUP_ID"
sudo bash scripts/forwardmax-delivery.sh status
```

需要用量的授权节点先安排维护窗口，按既有 [节点备份及回退方式](HTTPS_PROXY_PHASE01.md#主控及节点备份与回退) 备份，再从已校验升级的面板升级 Agent。代理子服务会随此次节点维护重新加载。已有域名、认证摘要和证书保留。无需重建代理。

```bash
sudo fwxm agent status
sudo fwxm agent upgrade
sudo systemctl is-active forwardx-agent.service
```

## 快速验收与公网边界

本阶段使用独立 IPv4 测试环境。Cloudflare API、DNS 权威端和 SMTP 使用隔离测试服务，代理连通性使用可信的隔离 CA 和控制目标。真实 Cloudflare Zone、实际邮箱提供商、国内线路和生产主机需在获授权环境中分别验收。

## 候选发布证据

源码 `84884193b63c3cb3dd9dcd9c8e350f25384ee9e9`，AMD64 和 ARM64 镜像索引 `ghcr.io/mingeven/forwardmax@sha256:5b288940d2689b163a144c0993dfa96dc9afb91d28f9952a6a30e91698075739`。发布包中的 AMD64 与 ARM64 GOST Runtime 和 FXP 与上一候选版的 SHA-256 完全相同。 [候选 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.322-https-platform-rc.84884193) · [CI](https://github.com/mingeven/Forwardmax/actions/runs/47276583059) · [发布校验清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.322-https-platform-rc.84884193/SHA256SUMS)

| 验收项 | 实际结果 |
| --- | --- |
| 自定义域名、TLS 和 IPv4 | Chromium 实际创建。隔离 DNS 拒绝错误 A、AAAA、占用端口。实际 HTTP、HTTPS CONNECT、认证和敏感目标访问限制通过。隔离 CA 和已部署证书验证通过。 |
| 公共域名权限、冲突和清理 | 全程 IPv4 TLS 调用隔离 Cloudflare API。普通用户被禁止，重复名称被拒绝。自动创建 DNS Only A 记录，服务清理后按归属清理自身记录，原外部记录保留。SQLite 本地测试验证了超级管理员委派和撤销。 |
| 连通性和累计流量 | 主控实际 TCP 与 TLS 检测通过。Agent 重启前已计量 8057 字节，重启后面板保留 8057 字节。SQLite 测试覆盖跨日、累计快照重放、台账世代、未上报和旧 Agent 状态。 |
| 国内观测 | 使用实际 IPv4 回环的成功与拒绝结果回放到服务探测仓库，确认未检测、成功、异常和探针离线分别显示。真实国内线路仍待验证。 |
| SMTP | 隔离 TLS SMTP 实际接收 3 封，包括测试邮件、到期和流量各 1 封。SQLite 测试验证重启去重与临时拒绝的三次尝试上限。 |
| 原有代理与转发 | 保留了隔离环境中正在传输的 GOST TCP 长连接，并验证原代理启停、Agent 恢复和按资源清理。v2rayN 链接实现继承上一期实测版本，本期执行剪贴板相关快速回归。 |
| 浏览器与数据库 | 浏览器打开真实管理页、公共域名授权、网络流量明细及独立邮件设置。Node.js 22 类型检查、56 项数据库、发送及界面相关检查、Go 代理与 ACME 快速测试通过。MySQL 和 PostgreSQL 的结果来自迁移测试，未部署外部数据库。 |

[原始集成测试记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.322-https-platform-rc.84884193/https-proxy-acceptance.jsonl) · [代理管理](https://github.com/mingeven/Forwardmax/releases/download/v2.3.322-https-platform-rc.84884193/https-proxy-running.png) · [公共域名与授权](https://github.com/mingeven/Forwardmax/releases/download/v2.3.322-https-platform-rc.84884193/https-proxy-public-domains.png) · [主机网络流量](https://github.com/mingeven/Forwardmax/releases/download/v2.3.322-https-platform-rc.84884193/hosts-network-traffic.png) · [主机邮件设置](https://github.com/mingeven/Forwardmax/releases/download/v2.3.322-https-platform-rc.84884193/host-email-reminders.png)

## 候选主控一键升级

适用于已初始化的 `/opt/forwardmax-lab` SQLite 主控。升级会短暂中断面板访问。命令校验升级脚本、清单、源码和镜像。保留脚本输出的备份 ID。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.322-https-platform-rc.84884193
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/panel-release-upgrade.sh" -o panel-release-upgrade.sh
  printf '%s  panel-release-upgrade.sh\n' 628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1 | sha256sum -c -
  sudo bash panel-release-upgrade.sh "$tag" 0bda86e93adddd65f4fe33a1d880e3c9c119c1e2855098b1f7b9e948e1a9955f
)
```

主控升级前后均可用同一发布的工具包备份。下列命令保存校验过的工具到 `/opt/forwardmax-rollout/v2.3.322-https-platform-rc.84884193`，保留现有镜像及数据。备份和回滚均需在该主控的维护窗口内执行。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.322-https-platform-rc.84884193
  version=2.3.322
  archive="forwardmax-source-$version.tar.gz"
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  for artifact in SHA256SUMS "$archive"; do
    curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
      "https://github.com/mingeven/Forwardmax/releases/download/$tag/$artifact" -o "$artifact"
  done
  printf '%s  SHA256SUMS\n' 0bda86e93adddd65f4fe33a1d880e3c9c119c1e2855098b1f7b9e948e1a9955f | sha256sum -c -
  awk -v name="$archive" 'NF == 2 && $2 == name {print; n++} END {if (n != 1) exit 1}' SHA256SUMS | sha256sum -c --strict -
  tools="/opt/forwardmax-rollout/$tag"
  sudo install -d -m 700 "$tools"
  sudo tar -xzf "$archive" -C "$tools" --strip-components=1 "Forwardmax-$version/scripts" "Forwardmax-$version/deploy"
  sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$tools/scripts/forwardmax-delivery.sh" backup
)
```

确定需要回退时，输入同一主控的备份 ID。回退会恢复该次备份的数据库和镜像。

```bash
(
  set -euo pipefail
  tools=/opt/forwardmax-rollout/v2.3.322-https-platform-rc.84884193
  read -rp '同一主控的备份 ID ' backup_id
  sudo bash "$tools/scripts/forwardmax-delivery.sh" rollback "$backup_id"
  sudo bash "$tools/scripts/forwardmax-delivery.sh" status
)
```
