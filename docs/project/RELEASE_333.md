# ForwardMax 2.3.333 候选发布与灰度操作


[候选 Release v2.3.333-monitor-rc.639abc97](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.333-monitor-rc.639abc97) · [SHA256SUMS](https://github.com/mingeven/Forwardmax/releases/download/v2.3.333-monitor-rc.639abc97/SHA256SUMS)。此标签取代初验资料中的 769ef760 示例。主控 2.3.333、Agent 2.2.233、FXP 2.2.126、GOST 3.2.6-forwardx.2。未升级生产主控或节点。

- 固定镜像 `ghcr.io/mingeven/forwardmax@sha256:c12d1be2a11492a7bc3bce4dfb71afe5ae2afafb5849a1c76edcb68098c662d1`
- SHA256SUMS 的 SHA256 为 `c5d305bcf43133b6d1462f0c9066574b544495be603b2c3a3e5e52c79a9d3504`
- 主流水线共 32 个作业，22 成功，10 按条件跳过，0 失败。独立网卡对照另计 1 项成功。两架构镜像分别校验版本、架构、源码标签和配置摘要，再核对 OCI 索引成员。CI 内部通过下载动作取得受测镜像并重算校验，避开云端 Actions 私有归档重定向 403。公开前比较全部 35 个本地文件和 GitHub 草稿资产 SHA256，公开后再次核对 34 项清单和清单自身、标签、版本、提交及 CLI 只读 check。云端再从公开 Release 逐件下载，35 个文件实算 SHA256 全部一致。
- 332 专项 94/94 通过，包含权限、监控历史、运维管理及兼容。原管理员、旧 Agent 2.2.232、HTTPS 控制通信和真实 TCP 恢复通过。SQLite 转 MySQL 和 PostgreSQL 含非空协议历史、去重与追加。Ubuntu 20/22/24 和 Debian 11/12/13 双架构容器回归通过。另有 Ubuntu 22.04 AMD64 宿主预检。未覆盖所有真实 VPS。
- 浏览器检查 1440 和 390 宽度，中英文和深浅主题，覆盖仪表盘、主机和转发监控、转发规则、详情协议切换及刷新保持，语言测试 9/9。使用隔离测试规则，无客户数据。备份与回滚夹具验证 SQLite、镜像归档、校验拒绝和失败时还原代理配置。未在生产做回滚演练。
- 本地 Agent 专项 14 个顶层用例、FXP 192 个顶层用例通过，另有 1 个要求完全断网的 IPv4 用例独立补跑通过。含 Guard、WireGuard、FXP 和 GOST 实传。未在每个工具上完成全速率和分协议误差矩阵。
- 两架构 GOST 在 6.4 Mbps 目标下，AMD64 纯 UDP 6.401599，混合 UDP 6.400960。ARM64 对应 6.400000、6.401279。最大偏差约 0.025%。发送、接收、面板增量分别为 12,865,200、16,197,600、12,846,000、16,188,000 B，逐组相等。TCP 仍有流量时，UDP 约 0.2 Mbps 触发告警，恢复至 6.38 Mbps 左右后解除。分别暂停 Agent 和主控后，原 TCP 中断 0，恢复监控约 1.31–5.24 秒。
- 同机 2 核 1 GiB、无 Swap，120 条规则、24 路 TCP，约 30 秒。332 到 333 的 Agent 单核 CPU 1.490% → 1.524%，RSS 37,696 → 38,296 KiB，监控消息体 17.48 → 19.12 Kbps。主控单核 CPU 2.550% → 2.551%，RSS 184,000 → 185,548 KiB。两版均无连接中断和额外探测连接。短窗不代表长期稳定性。
源码分支 feature/protocol-monitoring-333，提交 639abc97b1510c56fb6e2f7e69d2e30ba8da77f4。相对前一交付 9465ce0 只改两个验收工作流。与 2.3.332 的功能差异、协议能力矩阵、首轮失败记录及采样窗口见 [专项手册](https://github.com/mingeven/Forwardmax/blob/feature/protocol-monitoring-333/docs/project/PROTOCOL_MONITORING_333.md)。本页的发行摘要与命令优先于首轮测试时的标签示例。

## 上次跳过的 11 个作业

[上次运行](https://github.com/mingeven/Forwardmax/actions/runs/51373521837) 在监控分支手动调度，publish=false。以下作业均有明确的事件或分支限制。跳过不记作通过。

| 作业 | 跳过原因 | 此次处理及边界 |
|---|---|---|
| phase031 | 历史监控、调度、容灾等特定分支的 push | 复用历史长测，本次双架构短时实传、离线恢复及 120 规则对照。未重跑 60 分钟 |
| phase051-guest | 仅 fix/phase-05-1-stability 推送 | QEMU 三角色独立整机重启未重做。控制进程暂停不代表整机重启 |
| port-engines-guest | 仅 feature/restore-port-forward-engines 推送 | 补六引擎网络命名空间实传及内核规则恢复。未重做虚机重启 |
| phase06-checks | 仅 feature/phase-06-delivery 推送 | 当前分支执行安装器、备份恢复、共享代理、数据库与权限回归 |
| phase06-artifacts | 历史交付和生产出口分支的 push | 本次双架构原生镜像、SBOM、发行包校验取代旧阶段的未发布元数据 |
| phase06-l3 | 仅旧交付分支 push | 不复跑历史 10+15 分钟组合负载。独立短窗资源对照不代表长期稳定性 |
| production-exit-checks | 仅 release/production-exit 推送 | 没有修改调度策略。单独在无上联网卡的隔离命名空间通过 TestProductionExitIPv4Routing，验证 FXP 授权及白名单限制。未开通生产执行 |
| panel-help | 特定帮助和简化版本分支 push | 监控页面与中英文浏览器回归另测，未逐页重验整本手册 |
| simplified-operations | 旧简化、HTTPS 及定向回退分支 push | 当前分支复查原 332 专项和 HTTPS Proxy，未重做旧分支全量安装矩阵 |
| bandwidth-stability | 仅 fix/stability-ux-330 手动发布 | 在同一提交独立调度 [网卡验收](https://github.com/mingeven/Forwardmax/actions/runs/51498393100) |
| publish | 上次明确关闭发布 | 本次确认 SHA 并开启候选发布，所有依赖成功后才允许上传 |

[主流水线](https://github.com/mingeven/Forwardmax/actions/runs/51498206365) 的新增 protocol-engines 任务使用三套独立网络命名空间和受限 cgroup。GOST、Realm、Nginx Stream、iptables、nftables 每种执行 IPv4 TCP、UDP，socat 只执行开放的 TCP，每协议每轮 8 并发、每方向 8192 字节。内核两工具还验证双向计数非零、故意提交越界端口 65536 后原规则继续运行、暂停、恢复和相邻规则隔离。记录中 invalid-target 的 plan_failed 是预期拒绝。不能用回显通过推断所有工具的分协议 Mbps 均在 5% 内。链路开销和内核计数与应用字节仍需分开对齐。

## 现场验证与停止条件

1. 选一台非直播的 IEPL、AEP、PO0 或 CN2 灰度入口及对应出口。登记运营商端口范围、入口公网映射、实际专线接口、源地址、MTU、路由和出口，核对 IPv4。PO0 不支持逐规则指定 SNAT 源地址。不得改动生产路由、全局 IPv6 或系统防火墙。
2. 在受控 Windows 客户端、软路由、入口和出口同步时钟。按同一分钟记录应用发送量、软路由 NAT 命中、实际目的 IPv4 与端口、接口累计字节、面板实例与监听器增量。仅使用获授权的回显目标，不采集业务载荷。
3. 单独测试 6–7 Mbps TCP、原生 UDP、双协议并发、TCP 封装数据报、短时 UDP 降速恢复及直连绕行。对多入口地址重复核对规则归属。只对同方向同边界、稳定且无已知丢包的样本要求误差不超过 5%。直连不应增加规则计数。缺少可比出口样本时记录不可测。
4. 灰度顺序为备份、主控、原 Agent 联机检查、一台排空的入口、对应出口、其余节点。每批核对真实下一跳证据、长连接、历史、额度和系统资源。发现计量重复、持续超差、规则丢失、异常重连、IPv6 出站或认证异常即停止，保留日志与同窗数据，先回退新节点再恢复主控。主控恢复前另存升级后的数据。计划内断开也需提前通知业务方。

## 维护窗口命令

仅适用于受管 /opt/forwardmax-lab 和 systemd 节点。使用 Bash。外部数据库须另做原生一致性备份及恢复。以下命令未在生产执行。

### 主控备份

短暂停止主控，面板及监控有空窗。静态转发通常继续，动态策略可能受租约影响。记下备份编号及摘要，在异机加密保存。

```bash
sudo forwardmax backup && sudo forwardmax status
```

### 主控升级

先只读核对再升级。切换容器会短暂中断管理服务，不下发全局重启指令。

```bash
sudo forwardmax check --version v2.3.333-monitor-rc.639abc97 --checksum c5d305bcf43133b6d1462f0c9066574b544495be603b2c3a3e5e52c79a9d3504 && sudo forwardmax upgrade --version v2.3.333-monitor-rc.639abc97 --checksum c5d305bcf43133b6d1462f0c9066574b544495be603b2c3a3e5e52c79a9d3504 && sudo forwardmax status
```

### 节点备份

每台单独执行。备份同机二进制和状态。短暂停止 Agent，Guard 连接可能中断。备份含私密信息，禁止公开。

```bash
sudo bash -euc 'umask 077; systemctl is-active --quiet forwardx-agent.service; b=$(mktemp -d /var/backups/fmx333.XXXXXXXX); cd "$b"; for n in forwardx-agent forwardx-fxp forwardx-runtime; do cp -L "/usr/local/bin/$n" "$n"; done; trap "systemctl start forwardx-agent.service" EXIT; systemctl stop forwardx-agent.service; paths=(); for d in etc/forwardx/agent etc/forwardx-agent var/lib/forwardx-agent; do if test -d "/$d"; then paths+=("$d"); fi; done; tar -C / -czf state.tar.gz "${paths[@]}"; sha256sum forwardx-agent forwardx-fxp forwardx-runtime state.tar.gz > SHA256SUMS; echo "$b"'
```

### Agent 和 FXP 联合升级

使用经校验的 forwardmax-agent-delivery.sh 和 agent-proxy.sh，放在同一目录。国内节点可离线复制这两个文件，核心组件由主控分发。先在可信管理机核对主控 HTTPS 域名和 2.3.333 版本，再取得该实例的安装器指纹。

```bash
(set -eo pipefail; read -rp '可信 HTTPS 主控地址 ' P; curl -q -4fsS --proto '=https' "${P%/}/api/agent/install.sh" | sha256sum)
```

节点在两个脚本所在目录执行下行一次。Agent 2.2.233 与 FXP 2.2.126 同批下载、校验并替换，GOST 仍为 3.2.6-forwardx.2。没有独立的 fwxm fxp upgrade 子命令。Agent 重启、Guard 重建和 FXP 二进制变化后的实例重载可能断开相应连接，务必先排空。既有 Agent 2.2.232 可以先保留，但不能获得全部协议分类。

```bash
printf '%s  %s\\n' 134068b0dc7cfd2b9e55086fab3055200df7aed201ee05194824e1a3cb4852e2 forwardmax-agent-delivery.sh d3a16dc5661666ade476bf65aa0994b4e66abc2317ff5409242c0488eeaf9d09 agent-proxy.sh | sha256sum -c --strict - && read -rp '原 HTTPS 主控地址及安装器 SHA256，空格分隔 ' P H && sudo bash ./forwardmax-agent-delivery.sh upgrade "$P" 2.3.333 "$H" && sudo fwxm agent status
```

### 节点版本回滚

仅信任本机升级前生成、未被修改的 root 备份目录，核验后恢复三项二进制，保留当前身份与配置。影响与节点升级相同。检查运行进程是否已加载对应版本。身份或配置丢失时另行离线恢复同机状态，不能覆盖其他节点。

```bash
read -rp '同机备份目录 ' B && sudo bash -euc '[[ $1 =~ ^/var/backups/fmx333\.[[:alnum:]]{8}$ && ! -L $1 && $(stat -c %u:%a "$1") == 0:700 ]]; cd "$1"; sha256sum --strict -c SHA256SUMS; for n in forwardx-agent forwardx-fxp forwardx-runtime; do install -m755 "$n" "/usr/local/bin/.$n.rollback"; done; systemctl stop forwardx-agent.service; for n in forwardx-agent forwardx-fxp forwardx-runtime; do mv -fT "/usr/local/bin/.$n.rollback" "/usr/local/bin/$n"; done; systemctl start forwardx-agent.service; systemctl is-active forwardx-agent.service' bash "$B"
```

### 主控回滚

恢复备份时间点的数据库、配置和镜像。备份后的变更可能丢失。管理服务会短暂不可用，恢复后核对下发配置与节点当前状态。

```bash
read -rp '主控升级前备份编号 ' ID && sudo forwardmax rollback "$ID" && sudo forwardmax status
```
