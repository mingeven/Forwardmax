# 第三阶段监控验收

## v2.3.311 基线

| 证据项 | 实际结果 |
| --- | --- |
| 原有回归 | 960 项 Node 回归通过。Agent Go 测试、类型检查及客户端与服务端编译通过。 |
| 版本专项回归 | 36 项通过。包含监控数据窗、乱序、累计清零、容量、突增、UDP 缺失、旧 SQLite 数据迁移、管理权限、完整英文静态键覆盖和升级链接。普通用户、匿名和代登会话均无法读取监控总览，普通用户不能修改容量配置。 |
| 单条真实 IPv4 TCP | 隔离的 Linux AMD64 容器内，使用真实 Agent、GOST、SQLite 和 TCP 接收器。目标 7→12 Mbps，同一条连接继续运行。读取 7.036 Mbps 与 12.155 Mbps，并检出上传突增，阶跃到检测约 11.06 秒。接收器收到 45,735,936 字节。 |
| 真实 IPv4 UDP | 在同一隔离 GOST 监听器回环验证收到 30,208 字节响应，运行时累计 UDP 字节正常递增。期间该运行时仍返回 `currentConns=0`，主控将 UDP 活跃会话显示为缺失。 |
| TCP 活跃连接 | 第二次实测记录一个活跃 TCP 连接。稳定阶段读到 6.980 Mbps，阶跃后峰值 12.057 Mbps，突增约 7.38 秒，接收器累计 46,833,664 字节。 |
| 数据年龄 | 两次隔离测试各读取 12 个新样本，年龄范围分别是 127–1116 和 56–1435 毫秒。测试约每秒读取 API，公网和浏览器端到端 P95 待测。 |
| 迁移与容量 | SQLite 升级测试确认保留旧主机、规则和已用配额，重复初始化保留监控记录。真实界面已保存 50 Mbps 额定、49 Mbps 调度上限、5 Mbps 预留及主播规则关联，并写入人工开播事件。单元测试验证 102% 显示及共享 1000 Mbps 缺少保守容量的情况。 |
| 并行真实 TCP、UDP | 隔离主控、Agent 和 GOST 同时收到各 939,008 字节。已采样的全局上传等于两条规则上传之和。停止读取监控 35 秒期间原 TCP 连接继续传输 712,704 字节，重新打开时旧样本已标记过期。 |
| 暂时失联/重启 | 测试覆盖重复、乱序、计数清零、进程标识更换与延迟包过期。隔离场景未进行真实多机断网和直播采集开关故障注入。 |
| 多连接负载 | 单机 GOST 的两条 IPv4 规则分别承载共 12 路和 24 路真实 TCP 长连接，每路目标 7 Mbps。与接收器相比，单规则速率偏差分别约 0.017% 和 0.038%，所有连接存活。已另行执行 2 个合成入口、120 条配置及 12、24 条活动规则的缓存微基准。见 [资源报告](RESOURCE_BENCHMARK.md)。 |
| UI 实证 | 本地 Chromium 读取隔离面板与 Agent 实测值。桌面浅色及移动深色截图见 [手册](USER_MANUAL.md#第三阶段实时监控)。 |

| 运行时 | 第三阶段采集 | 验收范围 |
| --- | --- | --- |
| GOST | 原生监听有效负载、TCP 活跃连接、运行时累计错误 | TCP、UDP 已实测，UDP 活跃会话缺失 |
| Guard | 原生监听有效负载 | 复用计数路径，第三阶段真实流量专项待验收 |
| FXP | 沿用既有流量统计 | 转发兼容回归通过，规则高频采集待接入 |
| iptables、nftables、Nginx、Realm、socat | 视运行时与宿主权限使用已有计费统计 | 高频规则监控待接入，缺失字段在界面显示 |

真实 2 入口、多出口和长时间稳定性，真实 7→12 多主播同时突增，FXP 独立计量，规则级 RTT 和重传，精确 UDP 会话质量及实际出口归属仍待验收。生产站点和直播网络未用于测试。

## 第三阶段专项补强

| 检查 | 实际证据 |
| --- | --- |
| 后台采集与告警 | 原生镜像流水线在实际 2 核、1 GiB cgroup 中使用 SQLite、真实 Agent 和 GOST。退出管理员登录后再次提高原有连接速率，新事件由后台写入，TCP 连接保持。 |
| Agent 与主控故障 | 隔离双架构容器分别暂停 Agent 和面板 16 秒。Agent 暂停时界面标记样本过期，TCP 持续收发。各进程恢复后收到新样本，原连接仍在。[故障验收](https://github.com/mingeven/Forwardmax/actions/runs/46043307014) |
| 主控资源证据 | 两架构均通过实际配额和短时故障验证。原始工件含 cgroup CPU、内存峰值、面板及 Agent RSS、SQLite 主文件和 WAL/SHM 体积、回环总字节、采样年龄和连接中断数。[资源工件](https://github.com/mingeven/Forwardmax/actions/runs/46044865341) |
| 快速预警与持续异常 | 缓存回归覆盖 7→12 Mbps、多个规则同时变化、零流量后的新业务、稳定后再次升速、拥塞及恢复、主机计数与规则归属隔离。AMD64 容量流水线在验证过的 2 核及 1 GiB 限额下通过 120 条转发链、12/24 路持续负载与 24 路同时突增。[资源报告](RESOURCE_BENCHMARK.md) · [有效资源验收](https://github.com/mingeven/Forwardmax/actions/runs/46043132812) |
| FXP | 传统、HTTP、WebSocket、TLS 四种隧道以 IPv4 TCP、UDP 回环验证私有 socket 的计数、活跃会话、实测下一跳和增量变更时原有连接及计数纪元保持。 |
| Guard | 使用真实 IPv4 TCP socket 验证直接读取 TCP_INFO、首次缺失的重传基线、随后测得零重传及关闭后移除归属。 |
| GOST | 继续核对流量和活跃 TCP 会话。原生 UDP 活跃会话保持缺失。 |
| Linux INET_DIAG | 本地云内核返回 ENOENT，IPv4 与 IPv4 映射 socket 两项 INET_DIAG 用例跳过。能否提供相应规则质量取决于目标内核。 |
| 备份、迁移与事件 | SQLite 结构化导入导出验证容量、主播、事件及规则实例关联随 ID 重映射。独立 MySQL 8.0 和 PostgreSQL 18 服务各完成一次从 SQLite 的实际切换，关联与容量值保留。本地验证越过 30 天的记录从导出中过滤，并由清理任务删除。反向切回和真实服务器数据库回滚仍待验证。[跨库验收](https://github.com/mingeven/Forwardmax/actions/runs/46044865381) |

120 条转发链的负载试验使用本机两套 GOST 入口与两套 GOST 出口。24 路恢复常态速率后在有效 2 核、1 GiB 限额下续跑约 5 分钟，误差与无重复告警条件通过。[容量续跑](https://github.com/mingeven/Forwardmax/actions/runs/46043853050)

跨主机公网线路持续运行、逐跳抓包、生产条件的 SQLite 增长和 Agent 网络开销需要独立验收。P0 拥塞通道的阈值仍需真实受控网络压测评估误报率。

## Phase 03.1 正式验收 v2.3.314

| 验收项 | 正式版本实测 |
| --- | --- |
| 四节点 IPv4 与独立计量 | 两入口、两出口。GOST、FXP、Guard 各 40 条规则完成真实 TCP/UDP 验证。120 条规则的入口上下行累计与独立出口负载逐条一致，字节差为 0。每条只有一个计量边界。FXP、Guard 上报的 TCP 下一跳与实测路径对应。 |
| 路径故障和改路 | 断开指定出口的业务接口，受影响路径停止收发，另一路继续转发。恢复出口后改动 GOST 规则 25，实际出口从节点 3 切到节点 4，原有无关 TCP 连接中断数为 0。 |
| 规则网络质量 | 实际 TCP 连接数、客户端侧 RTT、重传和发送队列均取得可归属样本。FXP 和 Guard 有活动 UDP 会话数据。GOST 的独立 UDP 会话数和 TCP 下一跳显示缺失。 |
| netem 与拥塞检测 | 重度拥塞预警耗时 1.288、0.523 秒，确认耗时 2.312、1.543 秒。四轮分类正确，假阳性 0/2，假阴性 0/2。两轮正常工况施加低延迟与抖动。重度工况的限速、延迟、抖动和丢包有 qdisc 计数。 |
| 24 路原 TCP 连接 | 实际 2 核、1 GiB、禁用 swap 的 cgroup 中继续运行 3,600.62 秒。单路接收平均 7.000 至 7.053 Mbps，原连接中断为 0。主控重启和 Agent 控制网重连均验证了原连接继续送达数据。 |
| 无浏览器监控及单路突增 | 退出管理员会话，全程无浏览器。出口测得单路 11.998 Mbps，突增约 2.243 秒后进入首个异常样本并写入 SQLite。该次健康突增未被判为拥塞。 |
| 双架构及发布 | AMD64、ARM64 原生镜像和 Linux 兼容检查通过。正式 CI 要求 Guard 与 INET_DIAG 回归无跳过，后者在本地云内核的两项跳过记录保留。 |

Release 标签、两种架构的 OCI 配置标签和完整验收记录均对应源码 `c4a78c60384050da01b4bd52a8eaecf5077086f4`。发布记录的 AMD64 镜像配置摘要与实测镜像 ID 相同。已独立核对源码归档、元数据及 157 行原始 JSONL 的 SHA-256。[正式 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.314) · [完整原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.314/phase031-acceptance.jsonl) · [资源报告](RESOURCE_BENCHMARK.md#v23314-正式资源数据) · [正式 CI](https://github.com/mingeven/Forwardmax/actions/runs/46116976495)

镜像引用为 `ghcr.io/mingeven/forwardmax@sha256:55b84a82ebd6e31f47497e0cbc8b6cdb197e7ec7a3bcf5993feaf7e8ae15cdbd`。正式验收的四个节点位于 GitHub runner 的独立 IPv4 网络命名空间，延迟及误报率对应四轮已记录试验。[发布元数据](https://github.com/mingeven/Forwardmax/releases/download/v2.3.314/forwardmax-release.json)

### 诊断与复测记录

首轮 GitHub 验收通过原生 AMD64、ARM64 构建、Linux 兼容性和相关回归。runner 实际启用 2 核、1 GiB、无 swap 的 cgroup，四个 Agent 上线后，夹具设置未列在 Agent 上报地址中的主 IPv4 被主控拒绝。改用现有入口和隧道地址配置后，节点注册通过。发布门禁保留失败记录。[首轮验收](https://github.com/mingeven/Forwardmax/actions/runs/46110407462) · [实际 cgroup 与失败证据](https://github.com/mingeven/Forwardmax/actions/runs/46111177224)

短程诊断复用通过原生检查的 AMD64 镜像。固定 cgroup 下，全部 120 条 TCP/UDP 规则通过实测路径、独立出口双向字节和唯一计量边界检查。批量配置初期部分 GOST 与 Guard 规则尚未上报，夹具等待本地动作和至少两个计量样本收敛后开始正式测量。短程诊断范围止于独立计量，不计入拥塞或持续运行验收。[短程四节点诊断](https://github.com/mingeven/Forwardmax/actions/runs/46112369767)

有效限额下的 netem 实测记录到属于 Guard 规则的 RTT、TCP 重传及发送队列。两轮重度拥塞均在 5.741 秒确认，两轮正常工况未确认拥塞。样本数为四，误报率仅适用于这四轮隔离测试。调整前的 3 秒预警门槛保留失败记录。新版活动目标采样 1 秒，由最新样本直接唤醒上报，继续使用相同双证据判定。[原始 TCP 样本与试验计数](https://github.com/mingeven/Forwardmax/actions/runs/46113776599)

调整后复测在本轮实际 2 核、1 GiB cgroup 中完成 120 条规则计量与 netem。拥塞预警 0.515、0.777 秒，持续确认 1.536、1.800 秒。四轮均分类正确，观测到的假阳性为 0/2，假阴性为 0/2。预警时间为故障开始后首次读取到预警的时间。等待样本收敛期间以真实 UDP 包维持可观测会话，并继续核对出口字节。短程任务止于 netem。完整验收使用候选提交 `dc428a4`。[短程原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46114852874) · [完整验收](https://github.com/mingeven/Forwardmax/actions/runs/46114909410)

独立路径诊断验证原出口断开与恢复。其后修改 GOST 规则的目标时，旧实现重启共享运行时，另一条实际 TCP 连接中断。新版通过私有 Unix API 仅替换该规则的服务，区分同批共享配置变化，并沿用原服务回滚。本地固定版本 GOST 实测目标切换后流量进入新目标，原运行时中其他 TCP 连接和 UDP 转发保留。完整流水线先验收出口故障和手动改路，再进入拥塞和持续运行阶段。[修复前路径证据](https://github.com/mingeven/Forwardmax/actions/runs/46115470482)

修复后的四节点短程任务通过全部 120 条规则独立计量、出口故障恢复与 GOST 手动改路，原有无关 GOST TCP 连接继续转发。两轮拥塞预警耗时 2.292 秒、0.519 秒，确认耗时 3.312 秒、1.539 秒。四轮均分类正确，假阳性为 0/2，假阴性为 0/2。试验同时核对 qdisc 确实处理了受测数据包、重度工况产生实际丢包，以及所属规则的 RTT、重传和发送队列。正式候选 `c4a78c6` 的 60 分钟验收另有独立工件。[修复后四节点证据](https://github.com/mingeven/Forwardmax/actions/runs/46116578090) · [正式候选](https://github.com/mingeven/Forwardmax/actions/runs/46116976495)

四节点拓扑隔离主控通信和业务转发。测试客户端绑定业务网的 IPv4 网桥地址，两个独立入口与两个独立出口分别进入自己的网络命名空间。120 条规则在 GOST、FXP、Guard 平均分布，逐规则用独立出口 TCP 与 UDP 负载字节核对上下行累计，并确认仅一个计量边界。FXP 和 Guard 的 TCP 下一跳还需与实测出口一致。GOST 不提供可归属的实际下一跳或独立 UDP 会话数，从接收端观察到物理出口也不会在产品中补为已知值。测试覆盖这些 IPv4 字面地址链路，域名双栈选择及其他生产拓扑仍按各自运行时验证。

长跑退出测试管理员会话，全程不开浏览器。以相同 24 个 socket 检查主控重启和 Agent 控制网重连期间的持续转发，并独立测量单路 7→12 Mbps。故障注入位于测试容器网络命名空间。物理数据路径故障允许影响该路径的连接，报告另记影响范围和恢复结果。

合格的 Actions 运行产生 `phase031-acceptance.jsonl`。正式发布复核原始记录与镜像 ID 对应同一提交，并把记录纳入 Release 的 `SHA256SUMS`。[本地预检及回归记录](https://raw.githubusercontent.com/mingeven/Forwardmax/ebcb7e7f740167f5182d4a36f74869d27767ccf8/docs/project/evidence/phase031-local.jsonl)
