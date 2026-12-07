# 端口转发工具恢复与验收

开发分支为 `feature/restore-port-forward-engines`，源码基线为 `v2.3.330-stability-rc.cd289cff`（`cd289cff47e98c9b937b465e6a12f88c1bf1fabf`）。恢复六种工具入口时复用了上游 ForwardX v2.3.305 和当前仓库已有的工具、管理动作与依赖安装机制。产品简化提交 `e268344` 隐藏了普通新建端口转发的工具选择，原有 API、Agent 实现和工具安装器仍存在。[上游转发动作](https://github.com/poouo/Forwardx/blob/e92f977011673bfa327b0cda369c597a2ca3aa28/server/agentActionCommands.ts)

## 操作及能力

在「链路管理 → 端口转发」新建资源，选择主机、工具并检查依赖。在「转发规则」引用该资源，填写监听端口、目标 IPv4、目标端口及业务协议。GOST 为默认工具。Nginx Stream 由现有「系统设置」工具开关控制。旧资源的工具和历史数据仍按原配置使用。

| 转发工具 | 新规则业务协议 | PROXY 头 | 实时字节边界及依赖 |
| --- | --- | --- | --- |
| GOST | TCP、UDP、TCP + UDP | TCP 支持接收和发送 | 入口运行时业务字节。继续使用已发布的 GOST Runtime。 |
| Realm | TCP、UDP、TCP + UDP | TCP 支持接收和发送 | 入口监听的双方向内核字节。需要 Realm 2.9.4。UDP-only 模式显式关闭 TCP。 |
| nftables | TCP、UDP、TCP + UDP | 不适用 | 只对匹配原始监听端口的 DNAT 转发计量。需要 `nft`、`ip`、Agent 2.2.232 及管理员已启用的 IPv4 转发。 |
| iptables | TCP、UDP、TCP + UDP | 不适用 | 复用与原始监听端口关联的内核计数。需要 `iptables`、`iptables-restore`、`ip`、Agent 2.2.232 及管理员已启用的 IPv4 转发。 |
| socat | TCP | 不支持 | 入口监听的双方向内核字节。真实并发 UDP 回包超时，新规则只提供 TCP。已有 UDP 规则继续按原配置管理。 |
| Nginx Stream | TCP、UDP、TCP + UDP | 普通端口转发未提供 | 入口监听的双方向内核字节。需要 Nginx Stream 模块及现有系统开关。 |

工具缺失时，在系统配置的可信软件源可用的节点上检查并指定安装工具。

```bash
sudo fwxm agent tools status
sudo fwxm agent tools install nftables
sysctl -n net.ipv4.ip_forward
```

普通 UDP 表示承载 UDP 数据报。跨服务器加密和封装在隧道中单独配置。现有 GOST TLS/WSS、ForwardX V1/V2/V3 等隧道的实现及能力保留原状。本轮沿用 GOST Runtime 和 FXP 2.2.125。

## 隔离及数据口径

- 新建直转规则要求 IPv4 目标。内核规则只匹配应用时读取的本机 IPv4 地址及监听端口，规则标签包含规则 ID 和端口。主机添加或更改 IPv4 地址后，重新应用受影响的内核规则。
- nftables 将同一条规则的删除和新增放进一个事务。iptables 先校验目标表的完整批次，再以 `--noflush` 应用。Agent 批量采集之外没有为每条规则新增独立命令或探测。
- 工具切换仅允许没有关联业务规则的资源。已有规则应先在独立端口验证替代资源。在线跨工具切换和失败后恢复旧运行时仍需专项验收。已有无标签内核规则继续使用旧版语义，不能自动推认防火墙所有权。
- 主机实时速率继续使用选定网卡的累计字节和采样实际时间差。GOST 使用运行时计数。其他工具使用现有账本采集器的原始内核快照，包含协议开销。Agent 2.2.232 在双向计数齐全时才上报。主控按实际采样时间计算，重复样本忽略、重置后等待下一个样本，缺失和超龄状态单独显示。
- 累计与计费沿用原账本。实时速率不乘计费倍率。内核样本的频率由原有批量采集的负载策略控制。5 种非 GOST 工具的内核快照目前不生成连接质量或拥塞结论。

## 已取得的证据

- 浏览器真实打开新建端口转发表单，核对 GOST 默认值和六项工具，选择 Realm 并保存资源。使用临时 SQLite 主控。
- TypeScript 检查、前端构建、版本一致性检查通过。相关 Node 专项 58 项通过。Agent 的监控、流量计数、内核规则、交接及 TCPing 专项通过。
- 云容器中新增两条不同规则指向同一目标。nftables 和 iptables 均通过 TCP/UDP 收发、双方向计数、停用一条后第二条继续收发，以及重新应用。每轮每种协议并发 8 个请求，入口与目标之间双向各 8192 字节有效载荷。GOST 和 Realm 的 TCP/UDP 都完成了同规模隔离收发。两种内核引擎的原始输出一致。对每条规则，TCP 正向和反向分别计 10752 和 9920 字节，UDP 双向各计 8416 字节。UDP 有效载荷各为 8192 字节，差额等于 8 个 IPv4 和 UDP 头，每包 28 字节。
- 本地容器 cgroup 实测为 `cpu.max=400000 100000`、`memory.max=34359738368`、`memory.swap.max=max`。这个结果只计作 IPv4 功能实测。GitHub Actions 在源码 `9b5e21cf4d99e4e03a90b5655e489fa9602edd56` 上核对了实际 `cpu.max=200000 100000`、`memory.max=1073741824`、`memory.swap.max=0`。六种工具在各自开放的协议范围内通过 IPv4 并发收发。两种内核工具均通过双向内核计量、被拒绝的配置保留旧转发、停用与恢复及同目标规则隔离。这里的计量验收核对内核计数和有效载荷是否产生，误差测量及 Agent 到面板的实流计量仍需补齐。[专项 CI](https://github.com/mingeven/Forwardmax/actions/runs/47823860314) · [原始记录](https://github.com/mingeven/Forwardmax/actions/runs/47823860314/artifacts/16061322276)

专项 CI 原始工件 ZIP 的 SHA-256 为 `ed97589bf8b456304866dca453e2f9738e91476cb4628725fed870a1d9bfc99d`，工件内另有证据文件的 `SHA256SUMS`。云工作区下载该工件时收到 HTTP 403。GitHub 仍显示工件已上传。

## 发布边界

同一源码提交的 AMD64、ARM64 原生镜像构建和 CI 验证均通过。CI 覆盖 SQLite、IPv4 Compose、离线节点接入和隔离 TCP 带宽。候选发布仍需生成并核验发布工件、固定镜像摘要、SBOM 和校验文件。[双架构 CI](https://github.com/mingeven/Forwardmax/actions/runs/47823860358)真实面板与 Agent 的规则计量全链路、累计流量在恢复后的连续性、主控失联、本地整机恢复、缺少依赖以及跨工具切换回滚仍待验收。此次仅核对了依赖检测接口及预检提示，CPU、RSS 和监控连接数没有取得六引擎对照测量。真实 PO0 路径仍需获授权后现场对照。[PO0 专项](PO0_ENTRY.md#六种端口转发工具恢复专项)

尚无可用于升级的本轮候选标签和镜像固定摘要。现有测试节点的受支持基线仍为 `v2.3.330-stability-rc.cd289cff`，基线的主控升级、Agent 维护、SQLite 与镜像备份、主控及节点回滚命令见此前的[部署手册](STABILITY_UX_330_DEPLOYMENT.md)。
