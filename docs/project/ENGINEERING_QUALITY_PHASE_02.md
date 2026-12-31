# ForwardMax 工程质量第二阶段 · 可靠性修复和性能验证

**提交人工审查，暂不发布。** 六项 P1 反例和 Q14 测试竞态已分别复测。两项风险需要继续观察，包括默认接收缓冲条件下未能定位到具体 socket 的 UDP 丢包，以及双目标失效时随新连接增加的探测。生产起点未确认，跨版本直接升级尚未放行。

[第一阶段架构](ENGINEERING_AUDIT_333.md) · [17 项原始发现](ENGINEERING_FINDINGS_333.md) · [原计划](ENGINEERING_TEST_PLAN_333.md) · [跨版本初审和发布门槛](UPGRADE_REVIEW_PHASE_02.md) · [本轮证据与复现](evidence/quality-phase-02/README.md)

## 基线及变更范围

- 独立分支 `fix/quality-phase-02` 从 `feature/quality-audit-phase-01` 的 `4144fae399d93c0109146b8f9b0e3df8cba4d3aa` 派生，保留第一阶段原始记录。对应历史候选为 [v2.3.333-monitor-rc.639abc97](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.333-monitor-rc.639abc97)，源码 `639abc97b1510c56fb6e2f7e69d2e30ba8da77f4`。
- 最近业务代码为 `900993c7`，负载探针修订到 `2ceacdfa6bfc522669c2d56ac7e2e01499f2e351`。后续取证与文档不变更产品。当前源码保留 Panel 2.3.333、Agent/Guard 2.2.233、FXP 2.2.126、GOST 3.2.6-forwardx.2 的版本常量。**开发构建不可冒充原候选工件**。面板、Agent 与 FXP 需在后续发布时独立编号及校验。未替换 GOST、创建 Release、操作生产或合入 main。
- 代码位置以本分支符号为准。独立提交可用 `git log --reverse --oneline 4144fae3..HEAD` 核对。下列短文件名在 [before](evidence/quality-phase-02/before) 与 [after](evidence/quality-phase-02/after) 下，日志包含故意失败的对照和中间失败。

## 逐项复现、修复和回归

| 问题与提交 | 修复前复现 | 最小改动及修复后结果 |
|---|---|---|
| Q05 · `fc5e051b` | `before/filter` 复用旧 awk，Agent 和主控同时选中无标记的同端口外部 DNAT。只用文本重现旧选择，不在共享主机运行旧删除。 | `agent/main.go` 的遗留清理、`managedIPv4IptablesCleanup` 及 `server/agentActionCommands.ts` 的生成、过渡和孤儿清理不再按端口或目标猜测所有权。受管规则按正整数规则 ID、端口和完整注释定位，保留原带标记的统计链。独立网络命名空间中 4 条同端口同目标 DNAT 仅删精确标记的 1 条，无标记、相似 ID 和后缀均原样保留。见 `kernel / action / ownership-go`。归属丢失的旧条目可能残留，升级前人工比对，禁止按端口批量清理。 |
| Q03 · `00a28389` | `limits / agent-address / forwardx-fxp-address / bind` 捕获混合记录先选 IPv6、纯 AAAA 到达拨号边界、测速接受 IPv6、FXP 默认传输和 Node 隐式双栈监听。旧 IPv4 nft 命令还生成 IPv6 sysctl。未将这些现象推断成实际生产泄漏。 | `agent/metrics.go`、`main.go`、`link_speed*.go` 限定探测、主备、测速和 iperf 地址族。FXP `traffic.go` 给控制请求独立 tcp4 Transport，保留代理、TLS 和超时。面板 `server/index.ts` 生产显式 IPv4，开发回环默认不变。命令生成器拒绝不适用的内核目标。隔离 DNS 下 A 与双记录各拨 IPv4 一次，纯 AAAA 和 IPv6 字面量均零次。实际测速 12 条路径通过。见 `agent-address / forwardx-fxp-address / bind / speed`。上游代理自行解析的最后一跳、用户外部组件和真实公网仍需现场核验。 |
| Q01 · `c4d50560` | `before/guard` 同一发送端 125 包，约第 120 秒后端源端口从 51069 变为 53299，累计会话从 1 变 2。 | `agent/main.go:copyUDPToClient` 在读超时后于原会话锁内复核对象、双向活动时间和取消状态。仅延长仍活跃映射的下一次截止时间，保留空闲超时、容量和关闭路径。相同真实 124 秒上传发送 125 包，后端单端口，累计会话 1。空闲、对象替换、取消及活跃分支通过。见 `after/upload`。 |
| Q02 · `106cae0a` | `before/guard` 后端收到完整 request，客户端 CloseWrite 后直连收到 response，Guard 和本地主备收到空响应。 | `agent/main.go:relayTCP` 两条路径共用有界半关闭处理。正常 EOF 且两端支持半关闭时传递 FIN，最多等反向 30 秒。策略拒绝、错误和关闭仍取消等待。超出窗口的迟到回复可能被截断。三条路径均收全，速率等待取消、停机和空闲清理通过。见 `after/half`。 |
| Q02 复测发现的 FXP V3 边界 · `900993c7` | `after/fxp-first / frames` 出现复用流异常。单独用 `internal/v3/half_close_test.go` 延迟本地写完成通知，重现对端已收完 FIN、本地先报 closed pipe 且丢失回复。见 `before/fin`。 | `forwardx-fxp/internal/v3/session.go` 对已入队写等待物理写结果，保留写前检查、取消和超时，拒绝 FIN 后新写。针对性 30 轮和相关复测 12 轮通过，未改线协议和加密。见 `fin / repeat / fxp-final`。 |
| Q11 · `4772a017` | 首轮未命中，`before/retry` 重复热更新和失败重试后 race 报告并发读写目标列表。 | `agent/main.go:replaceTargetsLocked / pickTarget / markTargetFailure / checkHealth / handleConn` 在锁内取目标、配置代次和初始尝试预算。代次变化刷新排除集合，丢弃旧健康结果，不持锁拨号，不因更新扩张重试预算。旧探针、并发更新、过时失败和绑定失败保护共 4 项 × 10 轮通过。主监听关闭后老连接继续回显，新连接走备用。见 `retry / observe`。 |
| Q04 · `7480f92e` | `before/limits / inventory` 连续 3 轮均只读 64/65 个 Unix socket、512/513 条原生状态。 | `agent/monitoring.go / monitoring_fxp.go` 按页保存有界游标，原生每批最多 512，FXP 串行最多 64 次，总预算 500 ms，单次 85 ms。剩余时间不足时留到下批，跨页重复 ID 不冒充唯一绑定，缺测不填零。最终 race 轮 108.5 / 118.7 ms 累计覆盖 64 / 65 个 socket，原生第 2 页覆盖第 513 项。见 `rotation / inventory / agent`。超过单批容量时每项刷新间隔可能变长，端点持续失败仍会缺测。 |
| Q14 · `620842cb`、`b4758ecc` | `before/v3 / frames` 及 `after/fxp-first`，两个 V3 和两个 V1 用例启动监听后继续修改同一测试配置，读写栈落在夹具。 | `forwardx-fxp/v3_session_test.go / frame_reader_test.go` 启动前给监听端独立配置快照。V3 定向、V1 重复与 FXP 全模块 `-race` 最终无竞态。没有关闭检测或屏蔽原用例。见 `v3 / repeat / fxp-final`。 |

## 性能专项

[对照原文](evidence/quality-phase-02/after/ci-paired.txt)使用同一 Go 探针分别编译审计基线和修复版。GitHub Ubuntu 24.04 上每侧单独检查 cgroup v2 的 `cpu.max=200000 100000`、`memory.max=1073741824`、`memory.swap.max=0`。均只有回环 IPv4 路由，OOM 与 OOM kill 均为零。每轮 120 条 Guard 双协议监听，两个入口地址、两个回显目标。每路 1250 B × 每 10 ms 7 包，混合第 3 秒改为 12 包。每种 4 秒，收发包含序列检查，每秒执行真实采集和压缩。下表箭头表示修复前到修复后。

| 负载 | 每侧每方向有效字节 | 单核 CPU | RTT P95 / P99，µs | 抖动 P95，µs |
|---|---:|---:|---:|---:|
| 单路 TCP，7 Mbps | 3,500,000 | 1.92% → 1.97% | 90 / 111 → 92 / 265 | 40 → 40 |
| 12 路 UDP，84 Mbps | 42,000,000 | 11.33% → 11.13% | 520 / 560 → 520 / 582 | 116 → 119 |
| 12 TCP + 12 UDP，168 → 288 → 168 Mbps | 99,000,000 | 18.26% → 17.73% | 1018 / 1133 → 1030 / 1188 | 159 → 159 |

- 两侧每秒 120 条记录，混合回显依次为 168、168、288、168 Mbps，回显及规则双向计数相对发送字节误差 0%，连接计数符合预期。混合轮采样点 RSS 最大 45,280 → 45,056 KiB，FD 346 → 346，协程 476 → 476。采集加压缩最大 3.685 → 3.664 ms，Base64 报文体平均约 59.4 → 58.6 kbit/s。按四个报文总字节 × 8 ÷ 4 秒计算，不含 HTTP/TLS、心跳和其他控制通信。
- CPU、内存、延迟均包含同一进程内的 Guard、采集、合成客户端和回显端。未单独测出常驻 Agent 的成本。混合最大 RTT 1387 → 2216 µs，单 TCP P99 也有上升。只有一组短对照，不足以判定性能改善、回归或长期稳定性，不据此改转发缓冲、压缩级别或调度。
- [独立回收探针](evidence/quality-phase-02/after/observe.txt)连续建立和释放三轮，原版与修复版均见 24 个临时 pipe FD，额外两轮 GC 后恢复至 5 个其他 FD、3 个协程，没有遗留 socket。强制 GC 不能证明自然运行期间没有泄漏。
- 本地容器实际上限为 4 核、32 GiB，Swap 配额为 max。默认回显接收缓冲 212,992 B 时，两侧 UDP 回显 socket 分别掉 547 / 1192 包，其他 socket 记录 0 / 184 包。混合轮分别为 4509 / 2360 和 1243 / 0。只增大合成回显端的 SO_RCVBUF 到内核读回的 4 MiB 后，两侧本地和 CI 均收全。对照见两侧 `default / buffered` 及 `ci-paired`。未改宿主机或业务进程的缓冲设置。该现象受调度和接收端积压影响，其他 socket 掉包尚未精确归属，不能归因于运营商，也不能据此判定 Guard 无丢包。
- 首轮 `f2903791` 引入配对试验和六引擎 CI。旧探针让两入口随机申请端口，可能分到相同数字，进而在按端口索引的快照中合并。首轮出现 119 行而非 120 行，原日志未记录冲突端口，不能逐条反证。修订 `2ceacdfa` 在夹具内确保 120 个端口键唯一并记录内核丢包。保留 120 行和逐条协议计数断言，未放宽阈值。没有验证不同入口复用相同数字端口时的独立计量。

## 回归与历史功能保留

| 范围 | 此分支实测及限制 |
|---|---|
| v2.3.332 运维 | `ops` 94/94，覆盖原 332 运维、升级、定位、多入口 IP、域名及 DDNS、额度与停用、组及策略、地址展示、权限和 HTTPS。保留 FM-332-01 至 06 的既有测试和实现。 |
| 面板与控制链 | `panel` 66/66、`action` 21/21、`planner` 10/10，TypeScript 无错误。含任务、安装、认证、授权、调度、批量记账、监控、重连和真实 GOST 主备测试。四组总计 191 次通过，部分覆盖重叠，非全仓唯一用例数。 |
| Agent | `agent` 顶层 86 通过，1 个条件跳过。网卡实测由下面单独 CI 补齐。本地内核缺 INET_DIAG，两项子用例在 `ci-diag` 中均通过。`identity` 24 项、`https` 4 项通过。Agent 采用针对性回归，未运行需要已安装系统服务的全部集成用例。 |
| v2.3.333 原生监控 | `agent` 真实 GOST 120 规则、24 活跃，4.098 秒双向各 84,000,000 B，连接及计量错误均 0，三次批量采集 53.28 / 52.15 / 42.19 ms。纯 UDP 约 6.377 Mbps。混合规则每方向 TCP 1,600,000 B、UDP 3,360,000 B、综合 4,960,000 B。见 `ingress`，三个 IPv4 回环别名通过一个监听器到达同一目标。 |
| 网卡与上报 | [隔离 veth 与 iperf3](evidence/quality-phase-02/after/nic.jsonl)，70.04 秒采集，空闲、5/10/20/40/50 Mbps UDP、双向 TCP、2 秒短突发、24 路 TCP。对同接口同方向内核计数器的对齐窗口，参考值 ≥10 Mbps 时最大相对误差约 0.032%，突发峰值 51.747 Mbps。24 路 TX 166.679 Mbps 与同窗网卡一致。27 批接口数据共 17,078 B / 69 秒，最大 658 B。该任务独立于 Guard 资源对照。面板两组网络测试 17/17 通过。网卡含协议开销，不能用应用载荷直接替代。 |
| 六引擎 | [环境](evidence/quality-phase-02/after/engine-environment.txt)核实 2 核、1 GiB、无 Swap。GOST、Realm 2.9.4、Nginx Stream 1.24、nftables 1.0.9、iptables 1.8.10 的 IPv4 TCP 和 UDP 并发实转通过，socat 1.8 仅 TCP。内核两种另验计数、失败更新保留、暂停、恢复和同机规则隔离。仅小包功能回归，无每引擎独立吞吐和资源排名。 |
| FXP 与传输 | `fxp-final` 全模块 `-race` 顶层 194 项通过，1 项条件跳过。`resilience` 在无外网路由、仅 lo 的独立命名空间另验该项，包含两出口、授权及白名单拒绝，记录了关闭时的 drain 超时。该补测早于无关的 V3 FIN 修复。真实测速 `speed` 12/12，覆盖 tcp、tls、mtls、wss、V1、V3 各自承载 TCP 和 UDP，补齐 `agent-address` 的运行时条件跳过。 |
| 构建与备份 | `build` 的 Go 两模块依赖校验、vet、Linux AMD64 及 ARM64 静态编译通过，附本地开发构建 SHA256。运行测试使用 AMD64，ARM64 仅交叉构建。备份、维护、隔离恢复与保留外部资源用例通过。未签发新工件。 |

**保留中间失败。** `agent-first` 在构建繁忙时三轮仅覆盖 63/65。用例调整为最多 15 轮，逐轮断言游标确实前进、尝试不超过 64、返回不多于尝试且计数非伪零。生产采样预算不变。最终两轮覆盖 65。`fxp-first` 的 V1 竞态与 V3 尾帧问题均已分别定位。另一次 `fxp` 在 25 ms 握手测试超时，未证实根因，保持原超时。12 轮专测及最后完整 FXP race 均通过。没有用普通构建代替 race。

产品代码仅涉及 Agent 的 `main.go`、`metrics.go`、`link_speed*.go`、`monitoring.go`、`monitoring_fxp.go`，FXP 的 `traffic.go`、`internal/v3/session.go`，面板的 `server/agentActionCommands.ts`、`server/index.ts`。未修改 UI、schema、迁移、账本、额度、凭据或协议字段、安装器、GOST 补丁及其他引擎实现。上述检查证明选定路径仍可运行，未重新验收每个历史页面、系统发行版、旧 Agent 二进制和现场专线。

## 原 17 项交接及第三阶段建议

六项 P1 与 Q14 的处置见前表。其余 10 项保留原优先级，未经审查不实施优化。第一阶段的复现脚本、历史证据及 [A–F 验收矩阵](ENGINEERING_TEST_PLAN_333.md) 继续有效。

| 编号 | 现状与建议复核 |
|---|---|
| Q06–Q08 · P2 | 协议历史保留期、尚未落盘的桶和缓存淘汰差异沿用原始证据。按 1、5、15、31 天合成历史，分别验证断电、重放及缺口标注。先确认保留语义，禁止修改计费口径。 |
| Q09–Q10 · P2 | SQLite 排队和 FXP 慢上报风险未解除。保留原批处理测量。后续在隔离主控独立注入慢 POST、丢确认和写锁，测排队 P95/P99、WAL、待发送数量、旧连接吞吐与重放去重。 |
| Q12 · P2 | 共享接收队列、限速等待与 Guard 单向压力仍有待拆分。建议下一轮只给每个测试 socket 记录独立 drops 和队列、收发序号、调度等待。比较默认和增大回显缓冲、单个慢目标和健康旁路。未证明瓶颈前不改 Guard 数据路径。 |
| Q13 · P2 | `before/observe` 和 `after/observe` 均为两个失效目标、12 个新连接带来额外 24 次健康拨号，没有启动定时任务。这是本地主备失败路径，不属于已修的 TCPing 上报重试。建议先测并发故障峰值及恢复时间，经确认再评估按配置代次合并同一轮探测，避免延长恢复。 |
| Q15 · P2 | 保持现有授权与默认关闭策略。后续区分同路径替换授权文件、入口重启、租约更新、撤销及过期，不允许把控制链断开直接认作出口故障。 |
| Q16–Q17 · P3 | 保留依赖关系和压缩级别。下一轮单独测面板解压、全 Agent 实际上报、慢 socket、自然 GC 和稳定空闲窗口。此次采样耗时与接口报文体不能代表整机网络和 CPU。 |

建议后续按同机交替顺序重复短基准，记录 P50/P95/P99、应用字节、网卡、重传、抖动、队列、每进程 CPU/RSS/FD/堆与协程，并将采样成本和合成负载成本分开。再按人工批准的时间预算安排自然回收观察、主控停机与恢复、旧节点分批重连、两入口多出口和长连接保护。需要新增长时间负载时另行审批。本阶段未做长稳、跨运营商或生产验证；PO0/IEPL 内网路径、第三方代理最终出站和现场绕行需授权后独立对照。未进入第三阶段。
