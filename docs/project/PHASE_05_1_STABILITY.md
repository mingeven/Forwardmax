# Phase 05.1 稳定性验收

收尾分支 `fix/phase-05-1-stability` 基于 `feature/phase-05-resilience` 的 `5f7f5f9`。运行范围仍为隔离 IPv4 直连 FXP v1 TCP。入口保持固定接入。正式版本等待独立测试机的 24 小时实际验收与人工批准。[Phase 05 基线](EXIT_RESILIENCE.md#四节点复测通过)

## Agent 开销排查

Phase 04 出口验收两台入口 Agent 平均占单核 2.61% 和 2.50%，Phase 05 分别为 3.27% 和 3.18%。两次运行中 GOST 和 FXP 的 CPU 同样上升，样本来自不同 runner。该对比可定位排查方向，独立归因需要同机对照。Guard 与 Agent 共用一个进程。[基线资源](RESOURCE_BENCHMARK.md)

- 策略同步可能在连续 presence 请求中多次收到同一已验证版本，FXP 早已拒绝通过重复版本更新租约。Agent 现在只跳过同一个 FXP 进程明确成功应用的相同内容。更换进程、变更内容或先前请求失败均继续下发。既有策略和紧急停用仍走同一认证路径。
- 周期性容灾状态读取从同一受锁快照读取隧道和 Unix socket 的对应关系。发现遗留受管进程的扫描在策略循环中限为每五秒一次，已知进程的清除仍立即处理。FXP 主动探测频次和超时、备用选择和恢复阈值均沿用 Phase 05。
- 连接计数已证明存在业务活动时，采样器直接完成活跃性判断，避免为上次采样重复构建规则索引。无连接计数时继续比较字节计数、来源和生命周期。规则级快照的采集、计量以及告警采样节奏沿用原实现。

同机使用 60 条规则的活动快照对比该判断分支。基线每次调用耗时 4.20–4.37 μs，分配 18,472 字节并进行三次内存分配。本轮每次调用耗时 4.18–4.23 ns，内存分配归零。该用例只测量已知存在活动连接时的单次判断。入口 Agent 总开销以四节点样本为准。

同一台 runner 顺序测试两版镜像，24 路 7 Mbps 及两路专项连接各运行约 166 秒的采样窗口。两台入口 Agent 分别由 2.829% 降至 2.739%、由 2.697% 降至 2.613%，占用均按单核计算。首轮长压测仍记录 5.01% 和 4.81%，因此资源目标需按实际运行机评估。[同机及首轮资源记录](RESOURCE_BENCHMARK.md#phase-051-首轮资源采样)

## 整机重启与组合故障

已启用容灾的入口在 `/var/lib/forwardx-agent/exit-resilience/` 持久化受管标记。每次续约留在 `/run`，并绑定当前内核 boot ID。整机重启后已受管规则在取得新策略前拒绝新连接。显式关闭移除持久标记。进程级重启仍可载入同一启动周期中有效的短期租约。现有会话在没有主机或转发进程重启时保留原路径。

GitHub Actions 的四节点作业继续运行原监控回归、实际 2 核 1 GiB 无 Swap 的 60 分钟压力、以及控制网失联和业务异常。新增序列验证指定出口进程停顿叠加入口控制网断开、重复故障隔离、同一规则的两个出口同时不可用，以及实测流量超过配置的共享上游上限后拒绝新连接。最后一项验证共享容量账本，链路层真实拥塞另由 netem 测试覆盖。

自治配额包含仍占用共享上游的存量连接。出口故障后，旧连接由客户端断开并释放配额，入口才能用这一份容量接纳备用路径的新连接。组合夹具先检查已占满时的拒绝，再模拟故障连接客户端断开，同时保留独立入口的健康 TCP。调度不主动终止仍占用配额的连接。

首轮四节点实测中，单出口故障在 851 ms 摘除，备用新连接在 1,326 ms 收到响应。叠加主控失联、反复故障、两个出口同时不可用及共享容量不足均按预期处理。入口控制网恢复后策略在 4,959 ms 重新同步。两次实际拥塞快速预警分别为 1,293 ms 和 1,540 ms。该作业最后一次新连接检查超时，完整验收结论为失败，最后一个周期快照保留 26 条原 TCP 连接且累计中断为零。[原始四节点记录](https://github.com/mingeven/Forwardmax/actions/runs/46275794086#artifacts) · [资源及测试阶段摘要](https://github.com/mingeven/Forwardmax/actions/runs/46282497597)

独立 Ubuntu 虚拟机作业分别重启三台 guest，逐台读取前后 kernel boot ID。面板检查管理员和容量设置仍可读取。两台 Agent 在无主控时通过 systemd 和本地规则快照启动，核对节点身份、FXP 控制 socket 及新连接。入口旧策略失效须在取得新的隔离测试策略前拦截新连接。另一路宿主端 FXP 测试连接贯穿全部重启。三个 guest 功能测试与四节点硬限额压力分开记录。

最终镜像的主控、入口和出口 Ubuntu 整机重启均通过。主控 SQLite 管理员和容量设置保留，节点安装身份一致，Agent 与 FXP 恢复。入口冷启动拒绝旧租约，接收新策略后恢复接入，出口重启后可重新连接。独立健康链路在全部重启前后使用同一条 TCP 连接。虚拟机通过本地测试策略来验证 FXP 冷启动，认证注册和真实主控策略续约由四节点回归覆盖。[重启作业与原始记录](https://github.com/mingeven/Forwardmax/actions/runs/46274299145/job/141383198388) · [boot ID 和镜像证据](https://github.com/mingeven/Forwardmax/actions/runs/46275366269)

物理聚合队列专项让两个出口的 IPv4 回包经过同一个实际 netem 队列。双路合计由约 14.00 Mbps 降至 7.62 Mbps，配置限速 8 Mbps。队列记录 10,331 个包及 6 个丢包，未受限的业务仍约 1.00 Mbps。解除限速后三条原 TCP 连接继续传输，受限期间积压数据随原连接发出。该专项使用固定 FXP 通道，调度器的共享容量入场限制由上面的四节点作业验证。[共享队列 CI 和原始计数](https://github.com/mingeven/Forwardmax/actions/runs/46275382949#artifacts)

在具有 netem 权限的独立测试机可复用同一镜像运行物理专项。

```bash
FORWARDMAX_PHASE031_DISPOSABLE=1 node scripts/test-phase051-shared-bottleneck.mjs \
  "$FORWARDMAX_TESTED_IMAGE" "$FORWARDMAX_TESTED_COMMIT" "$FORWARDMAX_EVIDENCE_JSONL"
```

## 最终四节点复测

同一 AMD64 镜像通过完整复测。作业校验原生归档 SHA-256 和 OCI 源码标签，另核对修正后的验收夹具与镜像之间的运行时代码差异为空。本轮保留了收尾新连接探测原有时限，分别写出压力窗口和收尾选路的结果。原始 `phase031-acceptance.jsonl` 的 SHA-256 为 `acbf09825f216062a5260d0c9e7f6e30fd37a332bb0ebae44aee6a44d4c56096`。[完整复测和原始记录](https://github.com/mingeven/Forwardmax/actions/runs/46282626835#artifacts) · [计数、镜像及 cgroup 核算](https://github.com/mingeven/Forwardmax/actions/runs/46289247565)

| 项目 | 实测结果 |
| --- | --- |
| 资源隔离 | cgroup v2 CPU 2 核，内存 1,073,741,824 字节，Swap 上限 0 |
| 稳定性 | 两入口、两出口、120 条已配置规则，24 路业务加 2 路专项，持续 3,600.94 秒。26 条压力窗口内的存量 TCP 中断为零。60 次定时备用出口探测均首次成功，收尾探测通过。 |
| 吞吐与突增 | 24 路平均吞吐 7.000–7.053 Mbps，突增实测 11.997 Mbps。主控无登录会话期间仍记录突增。 |
| 单出口故障 | 1,986 ms 摘除，2,543 ms 收到备用路径首个响应，独立健康 TCP 保持。 |
| 组合故障 | 活跃旧连接占用自治配额时拒绝超配，释放后接纳一个备用连接。反复故障进入隔离。两个出口同时不可用时拒绝新连接。 |
| 控制恢复与共享容量 | 控制网恢复后 727 ms 同步。实测约 169.36 Mbps 流量下，将共享配置收紧至 1 Mbps 时两入口的新连接配额均归零，健康 TCP 持续运行。 |
| 拥塞及计量 | 两次真实拥塞快速预警分别为 1,286 ms、1,561 ms，持续确认分别为 2,311 ms、2,330 ms。两次正常流量扰动未被判为拥塞。 |
| Agent 资源 | 两入口在长压测中平均使用单核 5.08% 和 4.87%，仍高于 3% 设计目标。两台的 RSS 峰值均低于 50 MiB，监控请求体均低于 100 Kbps。 |

控制网独立失联、业务网异常、主控重启和 Agent 控制链路重连均覆盖在四节点作业内。整机重启使用独立 Ubuntu 虚拟机，长压测使用隔离容器，以各自原始记录作为证据。[详细资源报告](RESOURCE_BENCHMARK.md#最终-60-分钟资源复测)

## 构建与工件核对

运行时提交 `6bd5f6f3a59491473770a9e27f3392f03a4717ea` 的 AMD64 和 ARM64 原生归档分别重新校验 SHA-256、Linux 架构及 OCI 源码标签。工件审计为两张实际加载的测试镜像分别生成 SPDX 清单。以下镜像 ID 取自本地镜像配置，正式发布仍需在镜像仓库核对清单摘要。[原生构建](https://github.com/mingeven/Forwardmax/actions/runs/46274299145#artifacts) · [工件审计及 SPDX](https://github.com/mingeven/Forwardmax/actions/runs/46274863539#artifacts)

| 架构 | 镜像 ID | Docker 归档 SHA-256 |
| --- | --- | --- |
| AMD64 | `sha256:1a061b2b5a70da26ee712c09439783656dafaee7066985b4c071267fc9e9a6b0` | `96d1dc72d0be7c6bf7cd9886adbc15d8747b16c68273c571eb31e45efad7c153` |
| ARM64 | `sha256:812cc10cdbb9657a9b360109e6cb483d74586bbac98aa110095e8d228e7af0a6` | `4b2bd5cf890255b5231b0cac2a8184799db09e0a4b8df0a4b6ed4233928b2e9b` |

## 24 小时发版门槛

验收处于阻塞状态。当前缺少可连续运行 24 小时且具备独立 cgroup 和网络隔离权限的授权 Linux 测试机。正式发布保持冻结。

独立授权 Linux 测试机须对 Docker cgroup v2、IPv4 网络命名空间和 netem 有实际控制权限。导入已核对归档及 SHA-256 的原生镜像，`FORWARDMAX_TESTED_COMMIT` 填镜像 OCI 源码标签中的完整提交。运行脚本使用本分支 `a7f7820` 或包含该提交的验收夹具版本，核对运行时代码与镜像提交一致。以下独立 systemd 作业先完成四节点回归，再连续执行 24 小时低负载。容灾开关在两段试验中保持启用，断开 SSH 后作业继续运行。原始 JSONL 使用指定绝对路径，标准输出由 journal 保存。

```bash
sudo systemd-run --unit=forwardmax-phase051-qualification --working-directory="$PWD" \
  --setenv=FORWARDMAX_PHASE031_DISPOSABLE=1 \
  --setenv=FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE=1 --setenv=FORWARDMAX_PHASE05_RESILIENCE=1 \
  --setenv=FORWARDMAX_PHASE051_STABILITY=1 --setenv=FORWARDMAX_EXIT_LOWLOAD_24H=1 \
  "$(command -v node)" scripts/test-phase031-acceptance.mjs \
  "$FORWARDMAX_TESTED_IMAGE" "$FORWARDMAX_TESTED_COMMIT" "$FORWARDMAX_EVIDENCE_JSONL"
sudo journalctl -fu forwardmax-phase051-qualification.service
```

## 发布准备清单

- [x] 核对本轮 AMD64、ARM64 原生构建、Linux 兼容性、隔离组合故障、60 分钟压测、资源统计及整机重启工件。
- [ ] 复核目标硬件上入口 Agent 的单核 3% 资源预算。两轮长压测记录超目标，同机短窗记录低于目标。
- [ ] 在独立授权测试机以拟发布构建连续完成 24 小时低负载，保留 JSONL、容量、告警和校验记录。持续启用容灾时仍需实际 2 核、1 GiB、无 Swap。
- [ ] 核对源码提交、镜像摘要、双架构校验和及 SBOM，核对人工批准范围与维护窗口。在发布检查中保留生产自动调度默认关闭。
- [ ] 按固定摘要完成主控备份、节点分批升级和回滚演练。核对管理员、节点身份、规则、容量策略以及出口组加入和撤销。
- [ ] 若后续审批允许编写生产执行，先确定公网目标许可边界、IPv4 实际路径、授权租约和兼容范围，独立验收关闭后的静态行为与应急停接纳。当前构建的执行开关仍为隔离测试选项。

[部署与停用手册](DEPLOYMENT.md#phase-051-发布前的备份与回退) · [长期记录校验](EXIT_EXECUTION_ACCEPTANCE.md#测试方法)
