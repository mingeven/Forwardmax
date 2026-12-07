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

同一源码提交的 AMD64、ARM64 原生镜像构建和 CI 验证均通过。CI 覆盖 SQLite、IPv4 Compose、离线节点接入和隔离 TCP 带宽。候选发布仍需生成并核验发布工件、固定镜像摘要、SBOM 和校验文件。[双架构 CI](https://github.com/mingeven/Forwardmax/actions/runs/47823860358)

真实面板与 Agent 的规则计量全链路、累计流量在恢复后的连续性、主控失联、本地整机恢复、缺少依赖以及跨工具切换回滚仍待验收。此次仅核对了依赖检测接口及预检提示，CPU、RSS 和监控连接数没有取得六引擎对照测量。真实 PO0 路径仍需获授权后现场对照。[PO0 专项](PO0_ENTRY.md#六种端口转发工具恢复专项)

尚无可用于升级的本轮候选标签和镜像固定摘要。现有测试节点的受支持基线仍为 `v2.3.330-stability-rc.cd289cff`，基线的主控升级、Agent 维护、SQLite 与镜像备份、主控及节点回滚命令见此前的[部署手册](STABILITY_UX_330_DEPLOYMENT.md)。


## 延续验收

首次使用实际 SQLite 面板、认证 Agent 和受控 IPv4 目标进行联调的提交为 `56cc1f5a93763aced19ff0f7aa49d54bcc37a42d`。六种引擎实际完成了 TCP 收发。主控停止后，六种引擎继续转发，复联后每条规则的累计账本增加了至少 98% 的预期有效载荷。修改正在承载业务的 GOST 资源时，面板在下发前拒绝跨工具切换，原连接仍能收发。这项结果证明拒绝保护生效，实际在线切换和运行时失败回滚仍未验证。现有资源更新会先提交面板配置，再异步下发 Agent。Agent 的局部运行时回滚不能撤回面板已提交的期望状态。因而不能把已有规则的拒绝保护、同引擎配置拒绝或者 Agent 单元测试当作跨引擎失败回滚。[首次联调 CI](https://github.com/mingeven/Forwardmax/actions/runs/47826412388) · [首次联调原始记录](https://github.com/mingeven/Forwardmax/actions/runs/47826412388/artifacts/16063350834)

首次联调中，五种使用内核计数的引擎没有取得匹配受控负载的实时速率。面板此前将 25 秒窗口同时用于相邻内核样本的速率计算和数据过期判断，而普通 Agent 使用 30 秒稳态账本采样。修复后的面板允许 30 秒正常间隔和 15 秒调度、传输余量。内核规则从快照中消失后重新出现时先重建基线。Agent 采样频率、计费上报频率、原生 GOST 和主机网卡速率窗口沿用 v2.3.330 路径。监控和心跳门限的 52 项测试通过。

首次节点容器重启后，GOST 在原连接等待期限内未恢复。复测将记录容器重启后的实际 IPv4 和 Agent 恢复结果，并单独用 Ubuntu 来宾机的 boot ID 变化验证整机恢复。Ubuntu 来宾机测试与中国运营商线路、物理机和生产环境验收分别记录。

### 六引擎实际流量和资源

同一份源码 `795db1aec89ee2d0f3d58c7737bc5957128ed989` 的已校验 AMD64 镜像在隔离环境复测。每轮仅压一条业务流。目标回送的字节数与发送端实际送达一致。下表显示独立目标收到的有效载荷速率及面板在各自实际采样窗口的读数。不同窗口和计量边界会产生差异。Agent CPU 为单核占比。cgroup 内存包含面板、节点和前序空闲引擎。内核转发的 CPU 消耗包含在工作负载统计中。[实流和资源原始工件](https://github.com/mingeven/Forwardmax/actions/runs/47831219162)

| 引擎 | 计数来源 | 目标 Mbps | 面板入向／出向 Mbps | Agent CPU | Agent RSS | 测试组内存 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| GOST | `gost-native-v1` | 2.600 | 2.619／2.619 | 0.72% | 20.1 MiB | 202.1 MiB |
| Realm | `process-nft-v1` | 2.608 | 2.510／2.510 | 0.67% | 21.6 MiB | 219.9 MiB |
| nftables | `native-nft-v1` | 2.608 | 2.525／2.525 | 0.70% | 21.7 MiB | 227.3 MiB |
| iptables | `iptables-v1` | 2.609 | 2.547／2.547 | 0.69% | 23.1 MiB | 236.1 MiB |
| socat | `process-nft-v1` | 2.608 | 2.567／2.579 | 0.69% | 22.7 MiB | 239.8 MiB |
| Nginx Stream | `process-nft-v1` | 2.601 | 2.506／2.506 | 0.68% | 23.0 MiB | 354.9 MiB |

- 六种引擎的短时实际流量对照和计量来源复测通过。目标端在各观测窗口新增 0～3 条 TCP 连接。原始工件记录每轮的进程 CPU、RSS、控制链路字节和数据库占用。这个短时样本不代表大规模生产长稳测试。
- 新增其他规则时，先前建立的 GOST TCP 连接在测试中继续收发。活动资源的跨工具修改仍被拒绝。失败时恢复原运行配置的场景只覆盖了同引擎配置拒绝。
- 模拟常规 Linux 启动时，容器用临时 `/run` 保留持久状态和节点配置。六种规则都在重启后重新收发并追加累计账本。此前使用持久 `/run` 的容器重启后，首条 GOST 规则连接被拒绝。容器结果与新内核启动分开记录。
- 本轮 GOST 复联后，在 40 秒验收窗内累计增量未达到条件，前一轮同场景通过。停止主控期间的六条规则均完成双向数据传输。离线补报的结果在后续独立检查中核对。
- 修正工件盘挂载后，Ubuntu 来宾机中的六种引擎均已完成认证配置和 IPv4 收发。第一轮实机重启测试在主控来宾机重启阶段遇到连接重置。该次检查未记录具体是哪一条连接，且未到达六种引擎的节点整机重启阶段。[Ubuntu 来宾机首次六引擎证据](https://github.com/mingeven/Forwardmax/actions/runs/47832035961)

离线补报独立复测通过。该次先取得每条规则的有效计量基线，并按真实账本批次观察恢复，Agent 仍使用原重试和累计策略。停主控后每条规则双向各完成 524,288 字节有效载荷，复联约 15.8 秒后账本可见。GOST 两向均增加 524,288 字节。Realm 双向 526,116 字节，nftables 双向 526,064 字节，iptables 入向 525,960 字节、出向 525,908 字节，socat 入向 526,428 字节、出向 528,560 字节，Nginx Stream 入向 525,856 字节、出向 526,532 字节。内核计数包含协议开销。此处为单轮受控流量，早先未在原等待窗口内观察到 GOST 补报的结果继续保留。[离线补报 CI](https://github.com/mingeven/Forwardmax/actions/runs/47833311871)

### Ubuntu 整机重启及发布门槛

前一轮在签名校验通过的 Ubuntu 24.04 AMD64 来宾机中，只启动主控和入口来宾机。实际主控 boot ID 更新后，Realm、nftables、iptables、socat 和 Nginx Stream 的五条已建立 TCP 连接继续收发。GOST 在主控重启开始前有一次连接重置，因此这轮缺少 GOST 跨主控整机重启的有效持续连接样本。入口来宾机实测 boot ID 从 `6d650e47-219d-4264-9283-0efafbd4146c` 变为 `f9381683-a2a3-4021-bc02-6118ff1acc94`，节点身份保持，六种引擎均恢复接受新 IPv4 TCP 连接。[整机复测 CI](https://github.com/mingeven/Forwardmax/actions/runs/47835026788) · [原始记录](https://github.com/mingeven/Forwardmax/actions/runs/47835026788/artifacts/16067855275) · [原始检查点提取](https://github.com/mingeven/Forwardmax/actions/runs/47835887867)

候选发布门槛仍未达到。已有规则的在线跨引擎切换仍被前置保护拒绝，未到达目标引擎启用后失败并自动恢复原运行时的验收步骤。GOST 后续诊断复测已通过，前一轮连接重置的触发原因仍未确认。此轮主控产品源码对应 `795db1a`，补充脚本和报告不改变已测试镜像。真实 PO0、运营商 IEPL、现场全链路及生产节点的验收单独留待获授权的环境完成。

现行已发布版本仍为 `v2.3.330-stability-rc.cd289cff`。可执行的一键升级、Agent 升级、备份及回滚命令使用该版本的[维护手册](STABILITY_UX_330_DEPLOYMENT.md)。


### GOST 长连接诊断复测

沿用源码 `795db1a` 的同一份已校验镜像。在 Ubuntu 入口新增其他五种引擎之前先建立 GOST TCP 连接。该连接在新增期间及主控整机重启后继续收发。主控 boot ID 实际变化，另外五种引擎的已建立连接也继续收发。测前与主控重启完成后，入口 GOST 的 systemd InvocationID 均为 `758e138ad14845699065f5938d14cc0d`，主进程 PID 均为 `2490`，NRestarts 均为 `0`。Agent 日志中的 GOST 启动发生在建立基线之前。随后入口来宾机整机重启，身份保持且六种引擎再次恢复新 IPv4 TCP 连接。本轮未复现前一轮重置，前一轮失败证据仍保留。[诊断复测](https://github.com/mingeven/Forwardmax/actions/runs/47880591121) · [原始工件](https://github.com/mingeven/Forwardmax/actions/runs/47880591121/artifacts/16087124039) · [检查点提取](https://github.com/mingeven/Forwardmax/actions/runs/47881640516)

已有业务资源的在线跨引擎切换依然在面板保存阶段被拒绝。现有 Agent 局部运行时恢复之后，也没有撤销面板期望配置的机制。实际跨引擎启用和运行时失败回滚没有取得验收证据，因此独立候选版暂未发布。本轮 GOST 诊断只修改隔离测试和报告，产品镜像及 Agent 版本保持此前验收对象。
