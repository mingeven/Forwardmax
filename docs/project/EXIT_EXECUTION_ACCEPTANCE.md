# 出口智能负载均衡专项验收

稳定源代码继承 v2.3.315 及其验收文档。分支为 `feature/exit-smart-balancing`。数据面执行在明确开启的 IPv4 隔离环境中评估，默认关闭。保留 Phase 04 只读影子策略。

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
