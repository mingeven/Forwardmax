# 第一阶段复核记录

[主报告](../../ENGINEERING_AUDIT_333.md) · [问题表](../../ENGINEERING_FINDINGS_333.md) · [测试计划](../../ENGINEERING_TEST_PLAN_333.md)

2026-12-31。Linux amd64，Debian 13 用户空间，Go 1.24.13、Node 22.24.0、pnpm 10.28.1。初始 cgroup v2 的 `cpu.max=400000 100000`，`memory.max=34359738368`，`memory.swap.max=max`。本轮不属于 2 核 1 GiB 资源验收。使用项目冻结锁文件，初次下载中断后复用缓存成功。测试日志中的端口、SMTP 重试、TLS 失败和数据库均为临时测试数据。探针作为文本收录，不参与产品构建和自动测试发现。

## 结果索引

| 检查 | 结果与文件 |
|---|---|
| 版本、资产 | [35 资产摘要及 5 项重新下载摘要](release.json)。`node scripts/check-versions.mjs` 输出见 [332 专项首行](ops.tap.txt)。`tsc --noEmit --pretty false -p tsconfig.json` 返回 0。两个 Go 模块 `go mod verify` 均显示 all modules verified，`go vet ./...` 均返回 0 |
| 面板 | [332 专项](ops.tap.txt) 94/94，[补充专项](panel.tap.txt) 66/66，均无跳过。覆盖运维、监控、权限、选择地址、调度、安装脚本、计量及数据库事务 |
| Agent | [首轮](agent.tests.txt) Go 顶层 55 通过、3 跳过。[持久化和局部回滚](recovery.tests.txt) 18 通过。[HTTPS](https.tests.txt) 4 通过。不要把子测试或重复运行重复计数 |
| 实际 GOST | [两项补测](gost.tests.txt)为前述 3 项跳过中的 2 项。120 规则、24 路 TCP，4.163 s，双向各 84,000,000 B，连接和计量错误均为 0。混合测试纯 UDP 段约 6.366 Mbps，规则一双向各 TCP 1,600,000 B 加 UDP 3,360,000 B，综合各 4,960,000 B。多入口测试需另一个环境变量，[隔离重跑](netns.tests.txt)验证三 IPv4 别名同一监听器成功 |
| 未执行 | 本轮未提供 iperf3 与捕获输出路径，`TestMonitoringNetworkIperfCapture` 跳过，历史数据见 [nic.jsonl](../monitoring-333/nic.jsonl)。两种监听器的 INET_DIAG 子用例在当前内核均返回 ENOENT，隔离重跑仍跳过，不计作可测。Guard 自有连接 TCP_INFO 为另外的测试路径 |
| FXP | [竞态专项](fxp.tests.txt) 顶层 69 项，67 通过，2 失败。[同两项单独复跑](fxp-rerun.tests.txt) 再现，[不带 race 对照](fxp-control.tests.txt) 通过。读取与写入均在 V3 测试夹具。未把普通测试通过当成竞态解除 |
| 维护 | [运维清理](ops-shell.log.txt)、[备份与升级失败恢复](maint.log.txt)、[异地目录恢复](lab.log.txt)脚本均返回 0。部分 ERROR 是刻意构造的坏清单和路径拒绝。未对真实 Docker 服务变更 |
| 资源 | [三轮微基准](bench.txt)、[Guard 显式关闭](reclaim.log.txt)。32 会话 × 5 轮，测试进程每轮 FD 7 → 72 → 7，协程 3 → 37 → 3。初始堆 4,904,432 B，首轮 GC 后 7,304,136 B，末轮 7,333,376 B。含测试客户端、后端和缓冲池，不代表每条业务独占内存或长期泄漏结果 |
| 审计反例 | [UDP 及半关闭](guard.log.txt)、[主备数据竞态](race.log.txt)、[探测地址族](family.log.txt)、[65 socket](coverage.log.txt)。这些探针故意要求目标行为，在当前源码返回失败。仅 race 写侧模拟同锁热更新，真实读取行及调用栈见日志。沙盒不允许写 /var/log，日志失败提示与竞态栈分开 |
| 审计观测 | [FXP 串行 POST](batch.log.txt)、[旧过滤器](filter_check.log.txt)、[聚合与清理](history.log.txt)、[历史保留期](range.log.txt)。传输夹具只走 IPv4 回环或 Unix socket，地址族探针拦截拨号，不真实访问示例地址 |
| 文件清点 | [目录、代码量、静态图](structure.json)。按基线 git ls-tree 枚举，code/lines 为脚本列出的代码扩展名，排除命名匹配的测试与夹具，含空行和注释。静态图只处理 client/src、server、shared、drizzle 的 TS/TSX 相对及仓库别名静态导入和再导出，排除显式整条 type 导入。动态 import、编译裁剪、插件和运行时依赖需另看。未逐行审阅所有生成文件、外部依赖或移动原生代码 |

## 复现

在干净的独立测试工作区操作，使用本审计分支中的证据，产品文件须与 `e2bcb275` 一致。不要加载生产 .env 或指向现有数据库。以下为按需复核命令，不能当作生产安装脚本。首次使用先在本目录运行 `sha256sum -c SHA256SUMS`。

### 主控与静态检查

```bash
pnpm install --frozen-lockfile
NODE_OPTIONS=--max-old-space-size=6144 node_modules/.bin/tsc --noEmit --pretty false -p tsconfig.json
bash scripts/test-operations-332.sh
node --import tsx --test --test-concurrency=2 server/{scheduledTask,agentCrypto,monitoringEncoding,agentTrafficRoute,trafficAccountingBatch,agentInstallScripts,dashboardTrafficIdentity,agentGuardRecovery}.test.ts server/smartBalancing/*.test.ts
bash scripts/test-forwardmax-ops.sh
bash scripts/test-lab-maintenance.sh
bash scripts/test-lab-recovery.sh
for m in agent forwardx-fxp; do (cd "$m" && go mod verify && go vet ./...); done
```

### Go 专项

```bash
(cd agent && go test -race -timeout=120s -count=1 -v -run '^Test(Monitoring|Guard|ProtocolGuard|TCPingReport|GOSTNativeTraffic|WireGuardUDPProxy|IPLimit|AgentAuthProof|TrafficState|Failover)' .)
(cd agent && go test -race -timeout=120s -count=1 -v -run '^Test(Persisted|ManagedConfig|GostIncremental|GostRetirement|FXPTransition|AuthProof|AgentHTTP|UpgradeProxy|TCPingCounters|NetworkTargetDNSCache)' .)
(cd agent && go test -race -count=1 -v ./httpsproxy)
(cd agent && go test -run '^$' -bench '^BenchmarkMonitoring' -benchmem -benchtime=300ms -count=3 .)
(cd forwardx-fxp && go test -race -timeout=120s -count=1 -v -run '^Test(UDP|FXPUDP|Traffic|Monitoring|TCPExit|ExitEndpoint|Additive|Entry|Relay|V3)' .)
(cd forwardx-fxp && go test -race -count=1 -v -run '^(TestV3FallbackToHealthyExitStillWorks|TestV3PoolReportsEndpointFailureToSelector)$' .)
```

普通对照只对最后一行去掉 `-race`。GOST 用本版 SHA256SUMS 验证过的 amd64 Linux 运行时，`GOST_BIN` 取其绝对路径。多入口要求隔离命名空间，仅开启其中的回环。

```bash
(cd agent && FORWARDX_TEST_GOST_BINARY="${GOST_BIN:?}" go test -race -count=1 -v -run '^(TestMonitoringNativeGOST120Rules|TestMonitoringMixedGOST)$' .)
(cd agent && FORWARDMAX_TEST_GOST="${GOST_BIN:?}" unshare -Urn sh -ec 'ip link set lo up; go test -race -count=1 -v -run "^(TestNativeGOSTMultiIngressIPv4|TestMonitoringTCPReadsAnEstablishedIPv4Listener)$" .')
```

### 独立审计探针

从仓库根目录运行。下面函数只把附录文字挂载到 Go 测试编译视图，虚拟的 phase1 文件不会写入源码。测试期望可查看 [probes](probes/)。先单独运行所需探针。`guard` 约 124 秒，其他探针不安排持续负载。

```bash
evidence="$PWD/docs/project/evidence/quality-333"
run_forwardmax_audit_probe() (
  set -eu
  local name="$1" module=agent flags=()
  case "$name" in
    guard|family|coverage|reclaim) ;;
    race) flags=(-race) ;;
    batch) module=forwardx-fxp ;;
    *) exit 2 ;;
  esac
  local temp
  temp=$(mktemp -d)
  trap 'rm -rf -- "$temp"' EXIT
  cp "$evidence/probes/$name.go.txt" "$temp/probe.go"
  jq -n --arg virtual "$PWD/$module/phase1_${name}_test.go" --arg actual "$temp/probe.go" '{Replace:{($virtual):$actual}}' > "$temp/overlay.json"
  cd "$module"
  go test -count=1 -v -timeout=160s "${flags[@]}" -overlay="$temp/overlay.json" -run '^TestAudit' .
)
run_forwardmax_audit_probe guard
run_forwardmax_audit_probe race
run_forwardmax_audit_probe family
run_forwardmax_audit_probe coverage
run_forwardmax_audit_probe batch
run_forwardmax_audit_probe reclaim
```

其余探针使用独立临时 SQLite 目录、只读源码或固定文本。`history` 用新聚合器替代原内存对象，并跳过前几轮 flush 构造积压。`range` 写入合成行并调用真实清理和读取函数。`filter_check` 仅对文本执行固定 awk 过滤器。

```bash
evidence="$PWD/docs/project/evidence/quality-333"
node --input-type=module < "$evidence/probes/structure.mjs.txt"
node --import tsx --input-type=module < "$evidence/probes/history.mjs.txt"
node --import tsx --input-type=module < "$evidence/probes/range.mjs.txt"
python3 -I "$evidence/probes/filter_check.py.txt"
```
