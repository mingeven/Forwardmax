# 资源与性能报告

## v2.3.311 基线

实测容器配置请求 2 核与 1 GiB，云端挂载的有效 cgroup 读数为 4 核与 32 GiB。按进程读取现场 RSS，面板约 175 MiB，Agent 约 21 MiB，GOST 约 43 MiB。此读数来自回环 TCP 流量运行时的一次取样。实际 1 GiB 强制上限验收仍待在能够隔离 cgroup 的系统完成。

高频规则计数写入有界内存，原数据库路径仍按已有节奏处理计费。SQLite 实测磁盘 I/O、跨节点网络开销、Agent CPU 的完整压测仍待执行。

运行合成缓存基准使用 `pnpm exec tsx scripts/benchmark-monitoring.ts`。每轮模拟推进 3 秒，实际在进程内连续执行，包含样本结构校验、速率计算、突增判断和缓存读取。该结果针对缓存热路径。

| 活跃规则 | 配置规则 | 模拟入口 | 轮数 | 每轮 CPU/缓存路径 P95 | 进程 CPU 合计 | JS 堆变化 |
| --- | --- | --- | --- | --- | --- | --- |
| 12 | 120 | 2 | 360 | 4.51 ms | 549 ms | +6.98 MiB |
| 24 | 120 | 2 | 360 | 1.63 ms | 419 ms | +20.98 MiB |

每场均读到 120 个有效采样边界。耗时包含构造合成载荷与读取速率。堆变化受 GC 时点影响，不能作为常驻内存或不同规模间的线性估算。

## 回环 TCP 并发实测

在同一 Linux AMD64 节点启动固定 GOST 运行时、两条 IPv4 回环转发和两个接收器。从 GOST Unix socket 读取两条规则的字节及连接数，使用主控的实时速率代码处理。每路目标 7 Mbps，预热 5 秒，观测约 15 秒。第一组 12 条连接保留到第二组。

| 活跃连接 | 目标合计 | 采样合计 | 接收器合计 | 单条规则速率最大偏差 | GOST CPU 时间 | GOST RSS | 存活连接 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 12 | 84 Mbps | 83.334 Mbps | 83.321 Mbps | 0.017% | 0.37 秒 | 44.3 MiB | 12 |
| 24 | 168 Mbps | 166.613 Mbps | 166.549 Mbps | 0.038% | 0.55 秒 | 50.1 MiB | 24 |

本项覆盖真实传输、原生计数和速率计算。主控、Agent、SQLite 与界面的并发链路需要单独验证。全链路并发试验第一次在规则批量下发时遇到 GOST 动作前置条件失败，未取得完整采样。独立容器复测受云环境磁盘容量限制。多入口、多出口及 1 GiB 实际约束保持待验收。

## 第三阶段专项补强

命令 `node --import tsx scripts/benchmark-monitoring-runtimes.mjs /path/to/forwardx-runtime-linux-amd64` 启动两套 IPv4 回环入口、两套出口、120 条实际转发链和接收器。每路稳定目标 7 Mbps，最后 24 路同时提高至 12 Mbps。此处速度来自运行时计数和接收端字节交叉测量。监控处理直接消费 Unix socket 数据。

| 场景 | 接收端合计 | 监控合计 | 偏差 | 活跃 TCP | GOST 总 CPU 时间 | 四实例 RSS 合计 | 本地统计接口读取 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 12 路稳定 16.09 秒 | 83.904 Mbps | 83.835 Mbps | 0.083% | 12 | 0.94 秒 | 186.2 MiB | 1,000,052 字节 |
| 24 路稳定 24.14 秒 | 167.861 Mbps | 167.872 Mbps | 0.006% | 24 | 2.34 秒 | 200.2 MiB | 1,501,116 字节 |
| 24 路升速 10.08 秒 | 287.378 Mbps | 288.156 Mbps | 0.271% | 24 | 1.11 秒 | 207.2 MiB | 625,490 字节 |

24 路均在首个 2.006 秒采样窗出现预警并各自产生确认事件。生存 TCP 数保持 24。本地有效资源仍是 4 核和 32 GiB。单连接完整主控及 Agent 流程与四实例容量试验分别记录。前者使用实际 2 核和 1 GiB 的 GitHub runner 容器，后者本地结果只反映真实转发进程和监控计算。表中本地统计接口读取字节是 Unix socket 的响应数据，跨节点 Agent HTTP 开销和 SQLite 长期增长待记录。

120 条配置的合成缓存微基准再次执行 360 轮。12 路与 24 路的 P95 分别为 4.78 ms 和 2.08 ms，CPU 总时间分别为 569 ms 和 509 ms。

AMD64 容量流水线在同一容器内对四个运行时及采样进程施加实际 2 核、1 GiB 限额。启动时直接校验 `cpu.max` 和 `memory.max`，随后执行 120 条链路、12/24 路稳定负载及 24 路同时升速，持续检查存量 TCP 与接收端偏差，三个窗口均通过 5% 上限。原始测量保存在工作流工件 `monitoring-load-evidence`。[有效资源验收](https://github.com/mingeven/Forwardmax/actions/runs/46043132812)

独立本地续跑在恢复 7 Mbps 后保持 24 条原 TCP 连接 301.14 秒。接收端共收到 6,323,757,056 字节，实测 167.994 Mbps，监控 167.991 Mbps，差异 0.0015%。四个运行时总 CPU 时间 25.52 秒，末次 RSS 合计 215.2 MiB，统计 socket 期间读取 18,767,532 字节。确认突增事件总数保持 24，连接中断数为 0。该次本地 cgroup 仍为 4 核、32 GiB。

AMD64 同容器的实际 2 核、1 GiB 试验也追加了 150 轮、每轮约 2 秒的 24 路续跑。流水线检查续转、速率误差低于 5% 及突增确认数保持 24，结果通过。[有效资源下 5 分钟续跑](https://github.com/mingeven/Forwardmax/actions/runs/46043853050)

完整单连接测试另以 AMD64、ARM64 的 `monitoring-live-amd64` 和 `monitoring-live-arm64` 工件记录 SQLite 文件及 WAL/SHM 变化、采样延迟、cgroup CPU/内存、Agent RSS、面板 RSS 和回环接收字节。该字节值包含受控的业务流量与控制流量。每节点 Agent 在公网的网络开销仍需分别测量。[主控资源日志](https://github.com/mingeven/Forwardmax/actions/runs/46044865341)

## 最终 60 分钟验收

主控与四个节点运行于同一 cgroup v2 资源组。先读取实际 `cpu.max`、`memory.max` 和 `memory.swap.max`，并核对五个容器 PID 的 cgroup 归属。要求 CPU 配额相当于 2 核，内存 1 GiB，组内禁用 swap。受控负载发生器在资源组外。每 30 秒采集 CPU 时间、内存与 OOM 事件、进程 RSS、SQLite 文件和 WAL/SHM 大小、出口收发字节以及规则 TCP 进度。

控制网接口的收发字节统计包含 Agent 流量和同接口的协议开销。重连后按接口索引识别计数器重置。收发流量、SQLite 增长、吞吐和连接中断依据原始记录计算。控制网探测与业务传输分属两张隔离网。

本地 cgroup 的 `cpu.max` 为 `400000 100000`，`memory.max` 为 `34359738368`，Docker 驱动为 `none`。本地预检退出，正式资源指标来自 GitHub runner 的实际配额。[本地预检原始记录](https://raw.githubusercontent.com/mingeven/Forwardmax/ebcb7e7f740167f5182d4a36f74869d27767ccf8/docs/project/evidence/phase031-local.jsonl)

GitHub 四节点短程验收实际读取 `cpu.max=200000 100000`，`memory.max=1073741824`，`memory.swap.max=0`。该次覆盖三类运行时、独立计量、出口故障、改路与拥塞。完整持续运行数据以正式候选工件为准。[短程原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46116578090) · [正式候选](https://github.com/mingeven/Forwardmax/actions/runs/46116976495)

对照提交 `dc428a4` 在同等实际配额下完成 3,600.33 秒长跑。24 条原 TCP 连接中断为 0，单路平均实测 7.000 至 7.053 Mbps，出口测得突增 11.997 Mbps。主控重启与 Agent 控制网重连期间流量持续，管理员退出后的突增事件写入 SQLite。该次作业随后因旧版 GOST 手动改路中断无关连接而失败。[对照组原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46114909410) · [可公开核对的原始数据摘要](https://github.com/mingeven/Forwardmax/actions/runs/46120629791)

对照组 120 个资源样本覆盖 3,570.74 秒，组内累计 CPU 时间 831.04 秒。组内内存峰值为 644,427,776 字节，进程 RSS 合计最大采样为 766,976 KiB。SQLite 主文件由 2,584,576 字节增长到 3,821,568 字节，WAL 由 4,206,552 字节增长到 4,243,632 字节。按接口索引处理重连后的计数器变化，四个 Agent 控制网双向共记录 310,518,979 字节，包含同接口协议开销。

### v2.3.314 正式资源数据

源码 `c4a78c6` 的正式验收使用实际 cgroup v2 `cpu.max=200000 100000`、`memory.max=1073741824`、`memory.swap.max=0`。五个容器 PID 均验证归属该组。24 路同一 TCP 连接持续 3,600.62 秒，收到的单路平均吞吐为 7.000 至 7.053 Mbps，瞬时升速场景的出口实测均值 11.998 Mbps。原连接中断数、OOM 和 OOM kill 均为 0。[完整原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.314/phase031-acceptance.jsonl)

| 指标 | 正式验收实测 |
| --- | --- |
| CPU | 120 个采样点覆盖 3,570.07 秒，使用 791.71 CPU 秒，约为两核限额的 11.09% |
| 内存 | cgroup 峰值 638.17 MiB，采样最大使用量 540.48 MiB，进程 RSS 合计最大采样 742.28 MiB |
| SQLite | 主文件 2,605,056 → 3,829,760 字节，增长 1,224,704 字节。WAL 为 4,251,872 字节，SHM 为 32,768 字节 |
| Agent 控制网 | 两入口与两出口双向合计 311,725,586 字节，约 0.699 Mbps。对重连前后的接口索引分别计算计数增量，包含控制接口协议开销 |
| 最新规则采样间隔 | 120 条活动规则快照的最新间隔为 1,000 至 1,003 毫秒，中位数 1,001.5 毫秒 |

进程 RSS 合计可以重复计算共享页，组内实际内存以 cgroup 为准。IPv4 业务接口与 Agent 控制接口分开观察。CPU、SQLite 和控制接口采样区间按首末周期样本计算，连接存活时长按单调时钟计算。[正式 CI](https://github.com/mingeven/Forwardmax/actions/runs/46116976495)

## Phase 04 影子资源边界

v2.3.315 的实测长跑为 3,600.37 秒。一个 cgroup 覆盖测试主控、四个 Agent、各自转发进程及出口接收程序。客户端负载发生器在组外。`cpu.max` 为 `200000 100000`，`memory.max` 为 `1073741824`，`memory.swap.max` 为 `0`。每个容器 PID 均检查了实际 cgroup 成员关系。[原始证据](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315/phase04-acceptance.jsonl)

| 指标 | 实测 |
| --- | --- |
| 采样窗口 | 120 个周期样本，首末样本相隔 3,570.78 秒 |
| cgroup CPU | 795.24 CPU 秒，折合所配 2 核的平均 11.14% |
| cgroup 内存 | 周期样本最大 518.56 MiB，内核峰值 633.23 MiB，OOM 和 OOM kill 均为零 |
| 进程 RSS | 同时采样的全组 RSS 合计最高 730.93 MiB。各容器独立峰值为主控 236.61 MiB、入口 1 为 123.06 MiB、入口 2 为 146.53 MiB、出口 1 为 125.48 MiB、出口 2 为 124.84 MiB |
| SQLite | DB 从 3,145,728 增至 6,246,400 字节，净增 3,100,672 字节。首末 WAL 均为 4,264,232 字节 |
| Agent 控制网 | 四节点采样接口合计入站 125,484,372 字节、出站 196,268,703 字节。入口 2 重连时接口重建，按分段计数。数值包括管理通信和协议开销 |
| 转发 | 24 路原 TCP 连接零中断。单路约 7 Mbps，突增流以独立接收端核对 11.9998 Mbps |

RSS 可重复计算共享页，内存预算以 cgroup 数据为准。各容器独立峰值发生在不同采样时点。测试报告同时保留了 16 条影子批次日志的上限、故障恢复事件和两阶段的路由指纹。[调度验收](SMART_BALANCING_ACCEPTANCE.md)

## 出口专项资源目标

按 Agent 进程 RSS 与 `/proc/<pid>/stat` 的 CPU 秒分别统计入口和出口。PID 与启动 tick 同时匹配时才计算 CPU 差值。主控、FXP、GOST 与出口接收程序按容器和进程记录。控制接口同时承担认证、上报和其他控制请求，接口字节数口径为控制面总开销。

Agent 以短时缓存减少重复读取规则清单，FXP 仅查询规则涉及的运行时套接字。节点空闲时自适应降低频率，逐连接质量只检查活动套接字。同一活动节点上的各规则计数仍随运行时快照批量读取。新版主控可通过原有加密通道接收有界 gzip 快照，旧版继续收原 JSON。快照积压上限仍为一份，浏览器登录及转发运行时独立。单 Agent 内存 50 MiB、低于单核 3% CPU、监控通信尽量低于 100 Kbps 均以实测记录判定。[验收和运行命令](EXIT_EXECUTION_ACCEPTANCE.md)

四节点跑了 3,600.68 秒，记录 120 份资源样本。首末周期样本相隔 3,570.02 秒，内核 cgroup 峰值为 633.63 MiB。SQLite 主库净增 1,376,256 字节，WAL 从 4,210,672 增至 4,260,112 字节。主控 Node 平均使用单核 1.63%，RSS 峰值 240.35 MiB。[进程和控制网测量](https://github.com/mingeven/Forwardmax/actions/runs/46170320760) · [RSS 分布与 SQLite](https://github.com/mingeven/Forwardmax/actions/runs/46170422349)

| 统计范围 | Agent 平均 CPU，占单核 | Agent RSS P95 / 峰值 | 整个 Agent 控制接口双向平均 |
| --- | --- | --- | --- |
| 入口 1 | 2.632% | 40.73 / 51.81 MiB | 216.38 Kbps |
| 入口 2 | 2.535% | 40.33 / 45.99 MiB | 207.26 Kbps |
| 出口 1 | 0.036% | 23.06 / 23.40 MiB | 10.77 Kbps |
| 出口 2 | 0.037% | 22.74 / 22.80 MiB | 10.57 Kbps |

入口的 Guard 与 Agent 共用进程，因此表中包含 Guard 转发开销。独立 GOST 平均使用单核 1.79–1.87%，FXP 各节点为 1.81–2.23%。业务负载以出口有效载荷单独计算。入口 1 短时 RSS 超过 50 MiB，P95 低于 50 MiB。入口控制网总开销高于 100 Kbps，其中还包含心跳、配置和其他控制流量。本轮未单独测量监控消息在线路上的字节，监控通信目标和 24 小时常态资源待验收。

### 收尾计量口径

隔离试验设置 `FORWARDMAX_MONITORING_EVIDENCE_FILE` 后，Agent 在本地记录完成写入的监控字段字节、完整 presence 请求体字节和监控请求次数，只写计数及进程身份。监控字段计量包含 JSON 字段和加密后十六进制编码的增量。开始和结束使用同一进程的文件时间及计数差，按时长换算 Kbps。HTTP/TLS 头、认证挑战、失败的部分写入、应答和链路重传继续由控制接口总量覆盖。该计量通过真实 HTTP 请求和加密前后对照测试核对。

本地 60 规则合成快照测试中，gzip 第 1 级至第 3 级将压缩后 Base64 载荷从 2,024 字节降至 1,920 字节，耗时约从 53 μs 增至 67 μs。完整样本经往返比对一致，采样与告警节奏继续使用现有配置。线上通信量与 CPU 变化以隔离运行工件为准。

长测资源表分别记录主控、GOST、FXP 和 Agent 进程的 CPU 与 RSS。Guard 跑在 Agent 进程中，独立 CPU 与 RSS 列标记不可用，并保留 Agent 含 Guard 的实测。要进一步归因须采样 Go 内部 CPU 与堆，且堆占用和进程 RSS 使用各自口径。[长测与限制](EXIT_EXECUTION_ACCEPTANCE.md)

### 持续启用出口策略的实测

实际 2 核、1 GiB、无 Swap 的四节点环境采集了 120 个资源样本，首末相隔 3,570.70 秒。cgroup 内存峰值 660.16 MiB，SQLite 主文件净增 1,257,472 字节。下表 CPU 为平均单核占比，RSS 为采样峰值。[原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46223569338#artifacts) · [统计依据](https://github.com/mingeven/Forwardmax/actions/runs/46229297706)

| 对象 | 平均 CPU | RSS 峰值 | 单独监控请求体 | 控制接口双向总量 |
| --- | --- | --- | --- | --- |
| 主控 | 2.05% | 250.80 MiB | — | — |
| 入口 1 Agent（含 Guard） | 2.61% | 45.24 MiB | 73.31 Kbps | 213.18 Kbps |
| 入口 2 Agent（含 Guard） | 2.50% | 43.68 MiB | 71.74 Kbps | 209.68 Kbps |
| 出口 1 Agent | 0.04% | 23.49 MiB | 0.89 Kbps | 11.06 Kbps |
| 出口 2 Agent | 0.04% | 24.85 MiB | 0.89 Kbps | 10.80 Kbps |
| GOST（两个入口，各容器内 GOST 进程合计） | 1.71–1.78% | 54.26–54.44 MiB | — | — |
| FXP（四节点，各容器内 FXP 进程合计） | 1.79–2.33% | 40.69–46.39 MiB | — | — |
| Guard 独立计量 | 不可用 | 不可用 | — | — |

本轮数据覆盖 60 分钟压力与持续启用策略。24 小时常态资源仍待验收。入口监控请求体均低于 100 Kbps，控制接口双向总量约 210–213 Kbps。[专项验收](EXIT_EXECUTION_ACCEPTANCE.md#持续启用出口策略的-60-分钟验收)

## Phase 05 隔离容灾压力

四节点启用容灾策略，实际限额为 2 核、1 GiB、无 Swap。120 个资源样本覆盖 3,570.57 秒，cgroup 内存峰值为 651.57 MiB，SQLite 主文件净增 1,302,528 字节。主控平均 CPU 占单核 2.25%，RSS 峰值 262.22 MiB。[CI 与原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46247401272#artifacts) · [采样摘要](https://github.com/mingeven/Forwardmax/actions/runs/46253616599)

| 范围 | 平均 CPU，占单核 | RSS 峰值 | 监控请求体 | 控制接口双向总量 |
| --- | --- | --- | --- | --- |
| 入口 1 Agent（含 Guard） | 3.27% | 42.30 MiB | 73.46 Kbps | 236.33 Kbps |
| 入口 2 Agent（含 Guard） | 3.18% | 44.34 MiB | 72.45 Kbps | 233.18 Kbps |
| 出口 1 Agent | 0.048% | 23.33 MiB | 0.89 Kbps | 10.74 Kbps |
| 出口 2 Agent | 0.048% | 23.30 MiB | 0.89 Kbps | 10.48 Kbps |
| 各入口 GOST 进程合计 | 2.15–2.33% | 53.62–54.93 MiB | — | — |
| 各容器 FXP 进程合计 | 2.34–3.13% | 41.86–47.26 MiB | — | — |

入口监控请求体均低于 100 Kbps，两台入口 Agent 的压力期平均 CPU 均超过单核 3% 初始目标。监控请求体口径与控制接口总量分列，Guard 的资源继续计入 Agent。常态资源和泄漏判断保留至 24 小时验收。 [Phase 05 复测](EXIT_RESILIENCE.md#四节点复测通过)

## Phase 05.1 首轮资源采样

四节点使用实际 cgroup `cpu.max=200000 100000`、`memory.max=1073741824` 和 `memory.swap.max=0`。120 个周期样本的首末相隔 3,570.31 秒，内核峰值 653.50 MiB，OOM 和 OOM kill 均为零。CPU 累计 1,698.15 核秒，占已分配两核的平均 23.78%。SQLite 主文件净增 1,310,720 字节，WAL 从 4,218,912 增至 4,247,752 字节。120 个样本内记录的最后一个快照包含 26 条原 TCP 连接，累计中断为零。60 次周期性新连接检查均返回预期出口，收尾新连接检查超时，整项验收记为失败。[首轮原始文件](https://github.com/mingeven/Forwardmax/actions/runs/46275794086#artifacts) · [采样与 SHA-256](https://github.com/mingeven/Forwardmax/actions/runs/46282497597)

| 范围 | 平均 CPU，占单核 | RSS P95 / 峰值 | 监控请求体 | 控制接口双向总量 |
| --- | --- | --- | --- | --- |
| 主控 | 2.19% | 237.29 / 292.51 MiB | — | — |
| 入口 1 Agent（含 Guard） | 5.01% | 40.59 / 41.03 MiB | 75.83 Kbps | 241.28 Kbps |
| 入口 2 Agent（含 Guard） | 4.81% | 41.31 / 43.88 MiB | 74.98 Kbps | 224.30 Kbps |
| 出口 1 Agent | 0.056% | 22.59 / 22.75 MiB | 0.89 Kbps | 10.68 Kbps |
| 出口 2 Agent | 0.055% | 22.82 / 23.18 MiB | 0.89 Kbps | 10.45 Kbps |
| 各入口 GOST 进程合计 | 3.65–3.86% | 峰值 53.88–54.20 MiB | — | — |
| 各容器 FXP 进程合计 | 4.04–5.02% | 峰值 41.75–47.46 MiB | — | — |

两台入口 Agent 样本均高于单核 3% 目标。独立 GOST、FXP 同期 CPU 也高于 Phase 05 的另一台 runner，跨 runner 差异无法单独归因为本轮 Agent 改动。长期变化后续经授权灰度观察。

### 同机 CPU 对照

在同一台 GitHub Actions runner 顺序运行 Phase 05 源码 `e30d08a` 和本轮源码 `6bd5f6f`。两次均使用有效限额 2 核、1 GiB、无 Swap 的四节点环境，120 条配置规则、24 路 7 Mbps、2 路专项连接，且启用隔离容灾。完成预热后分别采样 166.47 秒和 166.48 秒，按不变的进程身份计算单核平均占比。[同机原始计数](https://github.com/mingeven/Forwardmax/actions/runs/46284001749#artifacts)

| 对象 | Phase 05 | Phase 05.1 |
| --- | --- | --- |
| 入口 1 Agent（含 Guard） | 2.829% | 2.739% |
| 入口 2 Agent（含 Guard） | 2.697% | 2.613% |
| 入口 1 FXP / GOST | 2.619% / 2.006% | 2.595% / 2.054% |
| 入口 2 FXP / GOST | 2.757% / 1.934% | 2.763% / 1.946% |
| 主控 | 1.988% | 1.862% |

两台入口 Agent 在同机对照中下降 0.090 和 0.084 个百分点。单次同机短窗用于衡量本轮改动，首轮长压测的超目标结果仍计入验收。

### 最终 60 分钟资源复测

四节点压测运行 3,600.94 秒。实际 cgroup 为 2 核、1 GiB、无 Swap，主控与四节点内的 Agent、FXP、GOST、Guard 和测试接收端计入组内。测试发送端在组外。120 个周期样本覆盖 3,570.56 秒，组内 CPU 累计 1,722.51 核秒，占两核配额的平均 24.12%。内存内核峰值 652.32 MiB，OOM 和 OOM kill 均为零。SQLite 主文件净增 1,277,952 字节，首末 WAL 均为 4,280,712 字节。[通过的压测与原始明细](https://github.com/mingeven/Forwardmax/actions/runs/46282626835#artifacts) · [核算记录](https://github.com/mingeven/Forwardmax/actions/runs/46289247565)

| 范围 | 平均 CPU，占单核 | RSS P95 / 峰值 | 监控请求体 | 控制接口双向总量 |
| --- | --- | --- | --- | --- |
| 主控 | 2.26% | 246.08 / 252.01 MiB | — | — |
| 入口 1 Agent（含 Guard） | 5.08% | 40.16 / 47.48 MiB | 74.82 Kbps | 239.95 Kbps |
| 入口 2 Agent（含 Guard） | 4.87% | 39.68 / 42.73 MiB | 73.75 Kbps | 234.35 Kbps |
| 出口 1 Agent | 0.057% | 23.08 / 23.45 MiB | 0.89 Kbps | 10.47 Kbps |
| 出口 2 Agent | 0.055% | 23.21 / 23.38 MiB | 0.89 Kbps | 10.19 Kbps |
| 各入口 GOST 进程合计 | 3.71–3.93% | 峰值 54.13–54.79 MiB | — | — |
| 各容器 FXP 进程合计 | 4.08–5.11% | 峰值 41.96–47.70 MiB | — | — |

两入口 Agent 的平均 CPU 仍超过设计预算。峰值 RSS 和单独的监控请求体符合原设计目标。控制接口总量还包含策略、认证和协议开销。Guard 运行在 Agent 进程内，独立的 CPU 与 RSS 不可用。现行短验收和后续灰度的资源口径见 [Phase 06](PHASE_06_DELIVERY.md)。


## Phase 06 快速验收

候选源码 `ed83aeabe3771b9d40f8306e5d2ea6e8686d2440` 在同一 AMD64 隔离 runner 依次完成 600.06 秒压力和 925.74 秒低负载。四个节点和 SQLite 主控纳入实际 cgroup 配额 `cpu.max=200000 100000`、`memory.max=1073741824`、`memory.swap.max=0`。负载发送端和 runner 系统服务位于测量组之外。组内累计内存峰值 667.5 MiB，未观察到 OOM。压力 20 个样本，低负载 15 个样本，按进程集合连续区间计算 CPU。面板主动重启的样本边界已单独记录。[CI](https://github.com/mingeven/Forwardmax/actions/runs/46349066237/job/141619582012) · [原始数据](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315-phase06-rc.ed83aeab/phase06-acceptance.jsonl)

| 指标 | 压力 | 低负载 |
| --- | --- | --- |
| 两入口 Agent 单核 CPU | 4.04%、3.96% | 1.46%、1.35% |
| 两入口 Agent RSS 峰值 | 40.83、40.91 MiB | 40.81、40.82 MiB |
| 两入口 Agent 文件描述符，首尾值 | 65 → 65、65 → 65 | 60 → 60、58 → 57 |
| 两入口监控正文 | 75.85、72.91 Kbps | 74.27、72.87 Kbps |
| 两入口完整控制接口流量 | 373.38、285.82 Kbps | 193.85、188.76 Kbps |
| SQLite 主库增长，WAL 持平 | 232 KiB | 224 KiB |
| 监测的健康 TCP 中断 | 0 | 0 |

Agent 单核 3% 为参考目标，压力阶段超出，低负载达到。低负载额外完成 12 轮专项连接创建及释放，采样窗口内未观察到 Agent 文件描述符异常增长。Go 堆剖析来自 L1 Agent 定向测试。完整资源摘要分别列出各节点的 Agent、GOST、FXP 和主控进程，进程内 Guard 的用量计入 Agent。短程数据的结论限于本次窗口。[完整资源摘要](https://github.com/mingeven/Forwardmax/releases/download/v2.3.315-phase06-rc.ed83aeab/phase06-report.json) · [Go 堆剖析工件](https://github.com/mingeven/Forwardmax/actions/runs/46349066237)
