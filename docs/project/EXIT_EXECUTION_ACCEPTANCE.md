# 出口智能负载均衡专项验收

开发从 v2.3.315 候选源码及其验收文档开始。分支为 `feature/exit-smart-balancing`。数据面执行在明确开启的 IPv4 隔离环境中评估，默认关闭。保留 Phase 04 只读影子策略。

| 执行器 | 本轮边界 |
| --- | --- |
| FXP v1 | 固定入口的私有 Unix 接口仅切换新 TCP 的准入策略。回环真实连接验证排空、共享上游配额、主备、故障超时前的安全再选和保持已有 TCP。 |
| GOST | 保留本身的出口选择及规则监控。现有共享配置更新能力不足以证明智能策略更新会保留全部同规则连接，故未启用该执行器。 |
| Guard | 保留单规则监听、计量与现有固定目标。候选未把 Guard 当作动态出口执行器。 |
| UDP 及实际质量 | 正常转发与可观测字段继承现有行为。仅有限制的 TCP 出口执行获得验证。缺失路径或会话指标显示未知。网络指标与 LiveStudio 软件丢帧分别统计。 |

## 测试方法

本地运行 FXP 实网回环和 Agent 测试、类型检查、SQLite 安装/注册回归、监控编码边界及规则监控回归。GitHub Actions 对 AMD64 和 ARM64 原生构建并在独立 Ubuntu AMD64 runner 上继续两入口、两出口和有效 2 核、1 GiB、无 Swap 验收。原有 120 条规则先完成 Phase 03.1 双协议独立计量和 netem 回归。另建两条专用 TCP 规则用于出口执行和排空验证，保留原来的 24 条 TCP 长连接。

24 小时试验需可连续使用约 26 小时的独立 Linux 运行环境。下面命令先完成完整压力回归，再使用两条约 1 Mbps 的 TCP 连接保存 24 小时资源样本。准备已完成原生构建且 OCI revision 与检出一致的 AMD64 镜像 `forwardmax:ci`。运行机需提供 cgroup v2、rootful Docker 和 netem。GitHub 托管单个作业上限为 6 小时，完整长时试验需要独立的授权运行机。[GitHub Actions 作业限制](https://docs.github.com/en/actions/reference/limits#existing-system-limits)

```bash
FORWARDMAX_PHASE031_DISPOSABLE=1 FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE=1 FORWARDMAX_EXIT_LOWLOAD_24H=1 \
  node scripts/test-phase031-acceptance.mjs forwardmax:ci "$(git rev-parse HEAD)" /tmp/forwardmax-exit-24h.jsonl
```

短程和 60 分钟记录不能替代 24 小时原始证据。完整发布条件还包括源码、镜像和校验清单的一致性。[资源目标](RESOURCE_BENCHMARK.md#出口专项资源目标) · [部署](DEPLOYMENT.md#出口执行隔离测试)

## 已核对的隔离结果

原生 AMD64、ARM64 构建与兼容检查已通过。四节点运行使用源码 `c530871ba6ff096c4f80a8c1e46f185c3aa87246` 的 AMD64 镜像，镜像配置 ID 为 `sha256:6771965b0731b0707b5232e7826c41f72795e68167d8866c74fcc26238a4aec4`。cgroup 验证 CPU `200000 100000`、内存 `1073741824` 字节、Swap `0`。[双架构与四节点 CI](https://github.com/mingeven/Forwardmax/actions/runs/46163562756)

| 验收项 | 实测 |
| --- | --- |
| 统一设备组登记 | 同一组安装授权登记了两个出口 Agent，返回各自身份，注册后自动成为所属主机组成员。 |
| 执行与排空 | 两入口各一条专用 TCP 规则。主控下发 25 秒策略，两入口分别获共享容量的 21 个并发名额。主出口排空后名额降为零，两入口的新连接均由备用出口接收，原两条主出口连接持续收发。 |
| 并发与故障恢复 | Go 回环使用实际 FXP 套接字，验证并发请求无法超过同一上游配额。主出口停机后，新连接由备用出口接收。主出口恢复且冷却到期后重新接收新连接，已有备用出口连接保持。原执行用例经过五次竞态检测。 |
| 规则计量和拥塞 | GOST、FXP、Guard 各 40 条双协议规则，两方向累计有效载荷均与独立接收端一致。两轮拥塞、两轮常态均分类正确，快速预警为 0.770 和 1.542 秒，持续确认分别为 1.793 和 2.562 秒。 |
| 60 分钟与控制面故障 | 关闭专用执行策略后，24 条原始 TCP 连接续跑 3,600.68 秒，零中断。每路出口平均 7.000–7.053 Mbps，独立接收端测得突增 11.9975 Mbps。主控重启、入口 Agent 控制网断连重接和管理员退出期间保留监控回归标准。 |
| 界面、编译与数据库 | 40 项 Node 专项、类型检查、Agent 和完整 FXP Go 测试、文档构建通过。SQLite 至真实 MySQL 和 PostgreSQL 的既有监控及策略数据迁移回归通过。 |

原始 JSONL 在上述流水线的 `phase031-acceptance` 工件中，SHA-256 为 `96c043b7766586f03c9f4d691ce2540eb45b1d3217ac866529c1b00214433049`。第一轮运行因测试规则缺少既有隧道 API 要求的 `forwardType` 停在配置阶段，复测修正了测试夹具。[原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46163562756#artifacts) · [原始数据摘录](https://github.com/mingeven/Forwardmax/actions/runs/46170253182) · [竞态回归](https://github.com/mingeven/Forwardmax/actions/runs/46166550309) · [跨库回归](https://github.com/mingeven/Forwardmax/actions/runs/46163629791)

24 小时低负载验收待执行。云工作区的 cgroup 挂载只读，当前配额为 4 核及 32 GiB，Docker cgroup 驱动为 `none`。托管 CI 的单作业运行限额无法覆盖这一项。当前专项保留开发分支测试工件，候选发布继续等待独立运行机的记录。
