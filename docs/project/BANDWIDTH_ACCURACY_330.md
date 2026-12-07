# v2.3.330 UX-021 带宽准确性与性能验收

## 源码审计

| 环节 | 检查结果与改动 |
| --- | --- |
| Agent 网卡 | 旧普通指标把所有非回环设备相加。网桥、VLAN、bond 成员及物理接口可能看到同一份字节。实时监控已有单接口路径，但受规则采样活跃度及 presence 上报节奏影响。新通道直接读取 Linux 每接口累计字节，优先选配置网卡，否则选最低 metric 的 IPv4 默认路由接口。采样带 ifindex，重建接口或计数回退会建立新基线。 |
| GOST / Guard / FXP | 继续使用运行时原始字节。规则上下行以入口的上传 / 下载定义，按实际规则实例与逻辑规则关联。也保留原有连接质量与预警采样。地址别名没有新实例，倍率只影响计费。现有规则来源和归属证据规则沿用。 |
| 上报 | 网卡约每秒采样，最近最多三个快照约两秒合并到已认证的 presence，保持原有活跃规则上报目标。断连只更新固定大小的最近快照，不补发无限队列。新 Agent 只在面板宣告能力后启用网卡通道。 |
| 主控 | 使用 Agent 单调时钟实际时间差。Mbps = 字节差 × 8 ÷ 秒差 ÷ 1,000,000。用进程代号、计数器身份和采样 tick 核对重启、接口变化、乱序和重放。回执缺失、过期和还没有两点时显示未知或待采样。 |
| 持久化 | 单秒网卡点只在内存处理。每接口最多保留 70 个最近点，地图与主机列表继续复用已有查询缓存。规则持久化沿用原有计费桶。桶平均不能解释为实时采样值，也不能用于恢复历史秒级峰值。 |
| 页面 | 主机管理与实时监控复用 `readHostBandwidth` 实时源，显示物理口径及单机详情最近窗口峰值。旧节点的聚合回退只在没有 per-interface 采样时使用。规则实时显示运行时原始速率，历史注明计费平均。 |

这些因素能解释不同窗口或不同计量口径的显示差异。用户现场 NY 面板的网卡、版本、采集算法和同步窗口未采集，本轮未对其准确性下结论。

## 实测

环境为受管 Linux AMD64 隔离云工作区，回环 IPv4，iperf3 3.18。通过 Debian 签名 InRelease 验证软件包摘要后，在临时目录解包运行。网卡参考用同一接口 `/sys/class/net/lo/statistics/{rx,tx}_bytes`。误差按对齐采样窗口计算。回环会同时记入 RX 和 TX，双向用例不可外推为物理网卡方向证据。

| 场景 | 业务流量 Mbps | 面板网卡 Mbps | 同窗参考 Mbps | 最大绝对差 Mbps |
| --- | ---: | ---: | ---: | ---: |
| 空闲 | — | 0.000 | 0.000 | 0.000 |
| 5 Mbps UDP | 5.000 | 5.113 | 5.120 | 0.007 |
| 10 Mbps UDP | 10.001 | 10.231 | 10.236 | 0.005 |
| 20 Mbps UDP | 19.996 | 20.474 | 20.465 | 0.009 |
| 40 Mbps UDP | 39.988 | 40.932 | 40.931 | 0.002 |
| 50 Mbps UDP | 49.985 | 51.163 | 51.276 | 0.114 |
| 双向 TCP | 两向各 20.089 | 39.936 | 39.963 | 0.027 |
| 24 路 TCP | 171.877 | 167.984 | 167.984 | 0.000 |

- 稳定 10 Mbps 以上，本次回环复测最大相对差约 0.22%。两个采集工具的开始和结束时刻有所不同，因此业务平均值用于口径对照。
- 2 秒 UDP 突发业务 49.984 Mbps，1 秒网卡峰值 51.163 Mbps。真实采样回放检查到突发结束 2.802 秒后，实时入向已回到 0 Mbps，最近窗口仍保留 51.163 Mbps 峰值。过期与重放测试中，最后一条旧样本不会返新或显示虚假零值。
- 实际 GOST 120 条规则，其中 24 条同时建立 TCP，每连接目标约 7 Mbps。约 4 秒内两个方向各处理 84,000,000 字节，逐规则与应用读写字节完全一致，无连接错误。原生批量读取 3.4～28.7 ms。另实测旧单条变更隔离和三个 IPv4 地址共用一个监听。
- 22 份网卡 JSON 快照共 21,317 字节，跨度 55.002 秒，约 3.10 Kbps，最大单份 996 字节。这里仅统计未压缩的网卡数据字段，完整认证、TLS 和原有业务上报开销须另测。
- 网卡采集微基准每次 17.9 μs / 6,480 字节分配（旧的双次聚合读取），36.1 μs / 22,445 字节分配（新的分接口快照）。这些数据只覆盖本地采样函数。

### GitHub Actions 实测

- 两个 IPv4 网络命名空间通过 veth 直连。iperf3 的空闲、定速、双向、24 流和突发用例通过同窗接口误差及方向检查，原始 `traffic.json` 和 `comparison.jsonl` 包含在 `bandwidth-accuracy` 工件。[隔离 IPv4 实测](https://github.com/mingeven/Forwardmax/actions/runs/47765620368)
- AMD64 和 ARM64 原生镜像均通过构建和实际运行。GOST 真实连接在 Agent 或主控分别暂停 16 秒期间持续传输。Agent 暂停时快照过期且速率为 `null`，恢复后重新采样。AMD64 还完成 Chromium 回归。原始记录为 `monitoring-live-amd64`、`monitoring-live-arm64`、`stability-amd64` 及 `stability-arm64`。[双架构 CI](https://github.com/mingeven/Forwardmax/actions/runs/47765620300)
- AMD64 单连接的 A/B 使用固定摘要 v2.3.329 镜像及构建自 `c60a68a0` 的镜像。两者均通过实效 cgroup 检查（2 CPU、1 GiB、无 Swap）及 7→12 Mbps 的同连接测试。`monitoring-comparison` 含进程 CPU/RSS、应用控制消息体速率、SQLite 文件大小、RTT 和实际吞吐。[A/B 原始工件](https://github.com/mingeven/Forwardmax/actions/runs/47765620300/artifacts/16036167083)
- SQLite 监控记录在 MySQL 8 和 PostgreSQL 18 的迁移回归已通过，原普通转发兼容测试在同一任务完成。[三种数据库迁移 CI](https://github.com/mingeven/Forwardmax/actions/runs/47767383172)

### 120 条配置和 24 路实际 TCP 的资源对照

AMD64 隔离环境仍为实效 2 CPU、1 GiB、无 Swap。应用在一条连接上执行 7→12 Mbps 突增，另 23 条各保持约 7 Mbps。首次运行中旧镜像完成，新镜像未通过测试脚本，不能据此下性能结论。对照记录在 GitHub 检查注释及原始工件中。[首次 24 路对照](https://github.com/mingeven/Forwardmax/actions/runs/47767030143/job/146454457069)

| 指标 | 已发布 v2.3.329，首次运行 |
| --- | ---: |
| Agent CPU / RSS（结束） | 1.39% 单核 / 35.16 MiB |
| 主控 CPU / RSS（结束） | 2.45% 单核 / 176.96 MiB |
| Presence 请求体 / 其中监控字段 | 20.54 / 12.95 Kbps |
| 额外 23 路的实收合计 | 160.84 Mbps |
| 主测试连接实收均值 | 8.99 Mbps |
| 入口 TCP RTT P95 | 0.025 ms（回环，26 点） |
| SQLite 文件增长 / 变更通知 | 0 B / 13 次（30.2 秒） |
| 中断的 TCP 连接数 | 0 |

SQLite 通知可能合并，只反映文件变更活动。稳定大小的 WAL 可以继续覆写，文件大小和通知均不能当作准确的 SQL 写入或事务次数。通信统计为应用请求体，包含已编码的监控字段，未计 HTTP 头及 TLS 封装。

随后客户端只按有业务字节的连接验收 24 路负载。新旧镜像均通过约 30 秒的吞吐和连接保护检查。两版的目标监听器承接了大量无应用数据的连接，Agent 同期 CPU 超过一整核。第一次旧镜像测试没有出现该现象。保留三次运行的差异，不能用这组 CPU 代表配置稳定后的监控常态。[带原始工件的双架构 CI](https://github.com/mingeven/Forwardmax/actions/runs/47769552147)

| 指标 | 已发布 v2.3.329 | 分支 v2.3.330 |
| --- | ---: | ---: |
| Agent CPU（单核百分比） | 145.11% | 139.96% |
| Agent RSS（结束） | 38.90 MiB | 39.91 MiB |
| 主控 CPU（单核百分比） | 2.48% | 2.47% |
| 主控 RSS（结束） | 177.69 MiB | 177.03 MiB |
| Presence 请求体 / 其中监控字段 | 21.84 / 14.24 Kbps | 28.27 / 19.77 Kbps |
| SQLite 文件增长 / 变更通知 | 0 B / 13 次 | 0 B / 11 次 |
| 24 路 TCP 实收合计 | 169.93 Mbps | 169.88 Mbps |
| 入口 TCP RTT P95 | 0.022 ms | 0.024 ms |
| 无应用数据的连接（含准备期） | 285,865 | 276,962 |
| 业务 TCP 中断 | 0 | 0 |

将规则集中下发并等待配置收敛后复测。旧镜像在 30.2 秒内完成 24 路真实流量，应用实收约 169.87 Mbps，Agent 为 1.26% 单核、36.09 MiB RSS，主控为 2.22% 单核、178.82 MiB RSS。Presence 请求体为 20.52 Kbps，其中监控字段 12.92 Kbps。SQLite 文件大小未增长，观察到 11 次文件变更通知。负载期只出现 3 条空连接，业务连接零中断。分支镜像在进入压力阶段前，最后一段 4 秒观察窗存在 43,380 条额外连接，未通过稳态前置条件。[分离准备期和稳态的复测](https://github.com/mingeven/Forwardmax/actions/runs/47772247384/job/146471201410)

同一配置的下一轮同时复现异常。v2.3.329 和分支镜像分别承接 188,958 和 187,517 条额外连接，Agent 分别使用 131.97% 和 131.13% 单核 CPU，业务连接均未中断。本轮调用栈没有捕获能归属这些连接的证据。[同期异常记录](https://github.com/mingeven/Forwardmax/actions/runs/47773994137/job/146476783715)

最新 AMD64、ARM64 完整构建检查通过。AMD64 稳态新旧镜像在相同的 2 CPU、1 GiB、无 Swap 条件下均完成约 30.2 秒负载，各观测到 3 条空连接。带异常触发条件的系统调用跟踪未启动，因为本轮未出现异常。该结果适用于配置收敛后的单机隔离负载。原有间歇性异常仍为开放问题。[最新双架构 CI](https://github.com/mingeven/Forwardmax/actions/runs/47775037694) · [稳态对照工件](https://github.com/mingeven/Forwardmax/actions/runs/47775037694/artifacts/16039154120)

| 指标 | 已发布 v2.3.329 | 分支 v2.3.330 `4a33cb7` |
| --- | ---: | ---: |
| Agent CPU / RSS（结束） | 1.19% 单核 / 35.00 MiB | 1.19% 单核 / 35.49 MiB |
| 主控 CPU / RSS（结束） | 2.05% 单核 / 178.17 MiB | 2.12% 单核 / 178.91 MiB |
| Presence 请求体 / 其中监控字段 | 21.12 / 13.52 Kbps | 27.50 / 18.39 Kbps |
| SQLite 文件增长 / 变更通知 | 0 B / 14 次 | 0 B / 11 次 |
| 24 路 TCP 实收合计 | 169.83 Mbps | 169.90 Mbps |
| 入口 TCP RTT P95 | 0.029 ms | 0.027 ms |
| 业务 TCP 中断 | 0 | 0 |

## 空 TCP 连接归因和修复

- 在实效 2 CPU、1 GiB、无 Swap 的封闭 IPv4 容器复现。约 1 秒的系统调用跟踪显示，旧版和未修复 v2.3.330 的 Agent 分别向目标端口发起 2,679 与 2,974 次 `connect`。在随后各自跟踪 GOST 的窗口内，其对该目标的调用数均为 0。[进程归因](https://github.com/mingeven/Forwardmax/actions/runs/47775037694/attempts/2)
- 增加仅供隔离诊断启用的计数后，未修复 Agent 出现 39,392 轮强制 TCPing，其中 39,391 轮在规则动作待处理时启动，39,389 轮将结果丢弃并留下强制请求。累计 202,464 次 TCPing 拨号与 0 次自检拨号。普通规则从本地状态发现，调度入口原先只检查显式探测列表。列表为空时，采集仍能启动，随后因动作尚未完成丢弃结果。采集结束立即唤醒了同一强制请求，形成紧密重试。[调用路径及实测计数](https://github.com/mingeven/Forwardmax/actions/runs/47789001266/job/146526263717)
- 修复后，规则动作排队时延后普通规则及拓扑拨号，独立服务探测继续按时检查。强制请求合并为一个待执行状态，队列清空后重新唤醒。现有周期、单轮探测参数及 GOST / FXP 工件沿用。回归用例在未修复代码上捕获错误启动，修复后通过。候选压测仍使用原来的空连接阈值并校验繁忙期间的强制轮数为零。

## 候选提交的最后复测

发布源码为 `cd289cff47e98c9b937b465e6a12f88c1bf1fabf`。同一实效 2 CPU、1 GiB、无 Swap 的隔离环境运行 120 条规则和 24 路真实 TCP。旧版与修复版业务总实收分别为 169.88 和 169.91 Mbps，业务 TCP 中断均为 0。旧版出现 245,895 条额外连接，Agent 使用单核 137.29%。修复版额外连接与动作繁忙期间的强制探测轮数均为 0，Agent 使用单核 1.23% 和结束 RSS 35.88 MiB，主控使用单核 2.12% 和结束 RSS 179.14 MiB。Presence 请求体 26.76 Kbps，监控字段 17.04 Kbps。SQLite 文件无增长，观察到 13 次文件变化通知。[发布提交 CI](https://github.com/mingeven/Forwardmax/actions/runs/47791732663) · [负载记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.330-stability-rc.cd289cff/candidate.jsonl)

发布提交的 IPv4 veth 复测使用 8 秒稳态窗口，误差阈值保持 3%。10 Mbps 及以上稳态流量的同窗最大相对差约 0.046%，双向 TCP 分别测得包接口入向 20.32 与出向 20.31 Mbps。2 秒突发的业务实收约 49.97 Mbps，网卡峰值 51.76 Mbps。[最新 IPv4 同窗数据](https://github.com/mingeven/Forwardmax/releases/download/v2.3.330-stability-rc.cd289cff/bandwidth-accuracy.jsonl)

`2.3.330` 主控与 `2.2.230` 发布版 Agent 在隔离环境实测完成 IPv4 注册、规则下发、GOST 业务和监控，持续约 7 Mbps 的阶段测得 6.94 Mbps。相同源码完成双架构、HTTPS 代理、IEPL 多地址同端口、FXP、原生 GOST、认证及 SQLite 至 MySQL/PostgreSQL 的迁移保护检查。[混合版本记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.330-stability-rc.cd289cff/mixed-agent.jsonl)

## 验收范围

隔离网卡误差、短窗峰值、120 条运行时计量、主控及 Agent 暂停恢复及稳态短时性能均分别留存实测记录。真实运营商 IEPL 和 NY 同网卡、同方向、同窗对照及生产验证留给现场验收。长期秒级峰值和精确数据库写入次数仍无实测依据。

主控 v2.3.330 配合 Agent 2.2.231 才启用新的约 1 秒网卡采样和批量上报。TCPing 紧密重试修复也在 Agent 2.2.231。旧 Agent 继续走原有协议与采样，节点由各自管理员安排升级。地址复制、监控导航、帮助、地理定位、地球及版本兼容展示只需升级主控。GOST 与 FXP 核心版本沿用。

复现入口为 `agent/monitoring_network_test.go`、`agent/monitoring_scale_test.go` 和 `scripts/verify-bandwidth-capture.mjs`。
