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

历史 24 小时方案需可连续使用至少 27 小时的独立 Linux AMD64 运行机。运行机需提供 systemd、可写 cgroup v2、rootful Docker、`sudo -n`、`ip`、`tc`、`nsenter` 及 netem 所需内核模块。测试负载发生器位于资源组之外，主控及四个节点同属实际 2 核、1 GiB、无 Swap 的资源组。GitHub 托管单个作业上限为 6 小时。[GitHub Actions 作业限制](https://docs.github.com/en/actions/reference/limits#existing-system-limits)

从 `fix/exit-qualification` 选择通过原生构建的完整提交，下载该次工作流的 `tested-image-amd64` 工件，将归档与校验文件放在同一目录。进入对应提交的检出目录，校验工件后加载镜像。现有脚本会核对镜像的 OCI revision、镜像架构、有效限额、各容器的 cgroup 归属和网络地址族。[收尾验证流水线](https://github.com/mingeven/Forwardmax/actions?query=branch%3Afix%2Fexit-qualification)

```bash
# 在下载工件目录校验及导入镜像，再回到对应 SHA 的源码目录执行测试。
(cd /path/to/tested-image-amd64 && sha256sum -c amd64.sha256 && docker load -i amd64.tar)
FORWARDMAX_PHASE031_DISPOSABLE=1 FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE=1 FORWARDMAX_EXIT_LOWLOAD_24H=1 \
  node scripts/test-phase031-acceptance.mjs forwardmax:ci "$(git rev-parse HEAD)" "$PWD/forwardmax-exit-24h.jsonl"
sha256sum forwardmax-exit-24h.jsonl
```

收尾夹具在原 24 路压力流之外维持两条专用 FXP TCP 流，主出口保持排空。每分钟让两入口新建连接，由最终收包端的 TCP 来源 IPv4 核对实际出口。低负载阶段继续维持两条专用 FXP 流，并用 GOST 和 Guard 各跑一条低负载连接。记录 `soak-exit-execution`、`low-load-exit-execution`、`low-load-complete` 和最终 `result`。保留原始 JSONL、SHA-256、双架构工件与源提交。资源组限额、拥塞快速预警 ≤3 秒以及 86,400 秒低负载原始证据均是发布门槛。[资源目标](RESOURCE_BENCHMARK.md#出口专项资源目标) · [部署](DEPLOYMENT.md#出口执行隔离测试)

用以下命令核对原始记录的必要条件。运行机上的 `forwardmax:ci` 须仍指向已校验的 AMD64 工件。

```bash
jq -es --arg sha "$(git rev-parse HEAD)" --arg image "$(docker image inspect forwardmax:ci --format '{{.Id}}')" '
  any(.[]; .stage == "image" and .source == $sha and .imageId == $image)
  and any(.[]; .stage == "cgroup" and .quota / .period == 2 and .memory == 1073741824 and .swapMax == 0)
  and any(.[]; .stage == "netem-classification" and .truePositive == 2 and .trueNegative == 2
    and .falsePositive == 0 and .falseNegative == 0 and all(.trials[] | select(.expected); .warningMs != null and .warningMs <= 3000))
  and any(.[]; .stage == "soak-complete" and .elapsed >= 3600 and .interruptedTCP == 0 and .exitAssignment.admittedOnBackup == 2)
  and any(.[]; .stage == "low-load-complete" and .elapsed >= 86400 and .interruptedTCP == 0 and .exitAssignment.admittedOnBackup == 2)
  and ([.[] | select(.stage == "result") | [.result, .source]] == [["passed", $sha]])
' forwardmax-exit-24h.jsonl
```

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

## 持续启用出口策略的 60 分钟验收

`fix/exit-qualification` 继承 `5237f71`。收尾复测使用提交 `761046f1c17e19b613ea9fceecf3f076b440a000`，完成原生 AMD64、ARM64 构建、Linux 兼容性矩阵和四节点验收。AMD64 镜像配置 ID 为 `sha256:7de11a8b63fb0f505cc87d7cda9cfd49629a9dbba30236911291dc1d842474e1`。读取到的实际 cgroup 值为 `cpu.max=200000 100000`、`memory.max=1073741824`、`memory.swap.max=0`。[复测 CI 和原始工件](https://github.com/mingeven/Forwardmax/actions/runs/46223569338#artifacts)

原 24 路业务与两条专用 FXP 会话持续 3,600.49 秒，存量 TCP 中断数为零。常态流量在 6.99998 至 7.05233 Mbps，脚本通过既定的 12 Mbps 突增校验。出口策略持续开启，每分钟从两入口分别建立新连接，共 60 轮。每轮由最终接收端核对来源 IPv4，两条新连接均通过备用出口。两次真实拥塞预警分别在 1.278 秒和 1.541 秒出现，持续确认分别为 3.319 秒和 2.559 秒。四轮 netem 测试中误报、漏报各为零。[原始记录摘要](https://github.com/mingeven/Forwardmax/actions/runs/46229297706) · [资源采样](RESOURCE_BENCHMARK.md#持续启用出口策略的实测)

工件 `phase031-acceptance` 内原始 JSONL 的 SHA-256 为 `3fd7ebf909d5638f5fff9a4b74fa9521df393620742f1e35df875915d181f247`。本地执行 24 小时命令在预检退出，环境为只读 cgroup v2、4 核、32 GiB、未限定 Swap、rootless Docker 且驱动为 `none`。24 小时试验待独立授权运行机，正式发布仍待此项验收。Phase 05 开发和隔离验证独立进行。
