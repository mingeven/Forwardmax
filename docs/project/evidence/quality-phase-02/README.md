# 工程质量第二阶段 · 原始证据和复核方法

[修复与测量报告](../../ENGINEERING_QUALITY_PHASE_02.md) · [升级审查](../../UPGRADE_REVIEW_PHASE_02.md) · [第一阶段原样本](../quality-333/README.md)

审计基准 `4144fae399d93c0109146b8f9b0e3df8cba4d3aa`。比较侧为当前阶段修复提交，配对 CI 的提交为 `2ceacdfa6bfc522669c2d56ac7e2e01499f2e351`。所有地址、身份、规则和数据库均为隔离合成夹具。没有使用真实直播数据。

## 校验

在本目录运行下面的命令。大日志和含行尾空格的原始记录以 gzip 保存，阅读时用 `gzip -dc`。另附的 `after/ci-paired.txt` 便于网页阅读，只去掉了行末空格。以 .gz 解压结果核对 CI 原字节。CI 工件重新打包为 .tgz 后的 SHA256 与 GitHub 原始 ZIP 摘要各有独立含义。

```bash
set -euo pipefail
sha256sum --check --strict --quiet SHA256SUMS
gzip -dc after/ci-paired.txt.gz | sha256sum
tmp=$(mktemp -d)
tar -xzf after/engines.tgz -C "$tmp"
tar -xzf after/nic.tgz -C "$tmp"
(cd "$tmp/engines" && sha256sum --check --strict SHA256SUMS)
cmp after/nic.jsonl "$tmp/nic/comparison.jsonl"
cmp after/engine-environment.txt "$tmp/engines/environment.txt"
```

| CI | 结果与记录 |
|---|---|
| [52958289983](https://github.com/mingeven/Forwardmax/actions/runs/52958289983) · `f2903791` | 整体失败。六引擎 job 163964601069 通过，`after/ci-engines.txt` 是 Checks 消息，`engines.tgz` 为原工件内容，含 source、环境、规则、各工具 JSONL、负例和 19 项清单。Guard 首轮探针未满足 120 行断言，保留 `ci-original-paired.txt.gz`。 |
| [52958866742](https://github.com/mingeven/Forwardmax/actions/runs/52958866742) · `2ceacdfa` | Guard 对照与两个 INET_DIAG 子项通过，六引擎复用上条已通过的 job。两次之间仅工作流和负载夹具变化。原始 `ci-paired` 解压 SHA256 为 `e3784d89e8b38bdeb044b186056005135453829dd18c72d2de2a1d40e02bd04f`，`ci-diag` 为 `d12a196b224b2dca54158cbb04073d5ecb72c505df245aaa038eac01b216ab68`，首轮 `ci-original-paired` 为 `1ec4cb6296d5ab616a0202a0b757582fc2e0d61c35ba6f259946db9599f97148`。 |
| [52959902136](https://github.com/mingeven/Forwardmax/actions/runs/52959902136) · `34821d78` | 复用 bandwidth-accuracy.yml 补齐 iperf3。含 `nic.tgz` 内原始 traffic.json、服务端日志、面板测试、source 和 comparison.jsonl。复核六引擎 SHA256SUMS 通过。首次大块 Checks 导出被截断，重组摘要不符，未采用。 |
| [52960322977](https://github.com/mingeven/Forwardmax/actions/runs/52960322977) · `cd5a2c0d` | 云工作区直下 Actions ZIP 遇到 403。在 CI 只读下载上述两份原工件，不重复跑流量。重新验证来源和引擎内部清单，按 3800 字符分块返回合成记录。本地按序拼接并校验 `engines.tgz` 和 `nic.tgz` 的摘要，分别为 `b485a7b0436d915d21f4f7f1cec21009c3fa1cc0891dc20b708991eb16e17dd2` 和 `1874665f54a75ddaeef24d568af63972edb5a5114afdc44b0296ebd36cf45b13`。未宣称本地独立重算原 ZIP。一次性取证工作流完成后移除，完整命令保留在相应提交。 |

`after/run-*.jsonl` 仅保存 GitHub API 中的运行、job 与工件标识、时间、结论和原始摘要，不保存访问凭据或临时下载链接。工作流结论限于各自覆盖范围。

## 文件索引

同名文件在 before / after 中分别指修复前和该项处理后的输出。after 同时包含修复中发现的问题。文件名省略 .txt 及 .gz。

| 文件 | 含义 |
|---|---|
| filter、kernel、ownership、ownership-go、action | 未标记条目被旧谓词选中，修复后的命名空间实测和代码生成、清理回归。 |
| limits、bind、agent-address、forwardx-fxp-address、speed | 早期地址族和 65 socket 反例、隐式与显式监听对照、DNS 和 transport、运行时补测。bind 只用独立 Node socket 核对绑定语义，没有启用生产面板。 |
| guard、upload、session、half、fin-original、fin | 单向上传、半关闭、原始 FIN 探针和修订后的固定时序对照。 |
| race、retry、inventory、rotation、v3、frames、repeat | 主备重试初次未命中和重复命中、状态页、socket、公用测试配置及 FXP 复测。 |
| agent-first、fxp-first、fxp | 中间失败保留，见主报告。agent、fxp-final、https、ingress、resilience、identity 是对应最终或补充运行。speed-first、build-first、https-first 是较早构建轮次。 |
| load、default、buffered、observe | 首版负载探针、本机默认接收缓冲、仅回显端增大接收缓冲、连续回收和主备。首版探针见 f2903791。默认缓冲组真实失败，不与通过组混算。 |
| ops、panel、planner、panel-status、maintenance、recovery、script、schema、build | 控制面、联调、类型检查状态、脚本、内存数据库、二进制和依赖验证。tsc 成功时无文本输出。拒绝损坏备份、错误目标和危险路径属预期。部分 Go 日志提示沙盒的 /var/log 只读，按实际断言与退出结果判断。 |

## 按需复核

只在无生产配置的独立 Linux 工作区操作，按冻结锁文件准备 Node 22、pnpm 10.28.1、Go 1.24.13 及模块缓存。需有完整历史。主机未安装引擎时不要加载生产配置。脚本在临时目录写日志，`panel.sh` 与 `agent.sh` 用于收集多项结果，调用者须逐项检查 status、FAIL 与 SKIP。不要只看收集脚本退出码。

```bash
set -euo pipefail
export R="$PWD"
export D=$(mktemp -d)
P="$R/docs/project/evidence/quality-phase-02/probes"
mkdir -p "$D"/{before,after}
git archive 4144fae399d93c0109146b8f9b0e3df8cba4d3aa agent forwardx-fxp | tar -x -C "$D"
bash "$P/build.sh"
node --import tsx "$P/schema.mjs"
bash "$P/panel.sh"
node --import tsx --test server/agentActionCommands.test.ts
(cd agent && go test -race -count=1 -v -run '^Test(GuardUDPTimeout|RelayTCPHalfClose|FailoverConcurrentUpdate|FailoverStaleFailure|QualityIPv4DNS|SpeedIPv4Only|LegacyCleanup|MonitoringFXPSocketRotation|MonitoringInventoryPages)' .)
(cd forwardx-fxp && go test -race -timeout 150s -count=1 -v ./...)
bash "$P/inventory.sh" "$R/agent"
bash "$P/compile-load.sh" "$D/agent" "$R/agent"
bash "$P/observe.sh"
```

- `compile-load.sh` 只通过测试 overlay 适配两个版本的采集函数签名。每轮按 [配对工作流](../../../../.github/workflows/quality-phase-02.yml) 在独立命名空间运行 `before.test`、`after.test` 并核对生效 cgroup。设置 `FM_ECHO_DEFAULT=1` 可保留测试回显端默认缓冲。两个 `*-obs.test` 用 `-test.run '^TestObserve' -test.v`。每个进程仅使用回环和合成目标。本地限额与 CI 分开记录。
- `kernel.sh` 要求独立测试机支持 user/network namespace 和 iptables，仅在新命名空间写入夹具。不得移除隔离或在宿主机重放。旧版仅运行[第一阶段过滤器与 overlay](../quality-333/README.md)。`inventory.sh "$D/agent"`、旧会话、旧竞态等为故意失败的对照。FXP 公网形式测试只在断开所有上行的独立命名空间用 lo 的 11.77.0.1/32 和 11.77.0.2/32，确认无默认路由后设置 `FORWARDMAX_TEST_PUBLIC_NETNS=1`。
- GOST Linux amd64 使用校验过的 `232a3bd87722085d213f716358ead57ae08e64b903e35b7b520d2f4402547b41`。按 [兼容测试工作流](../../../../.github/workflows/linux-compatibility.yml) 在运行 linkSpeed.test.ts 时设置 `FORWARDX_SPEED_FIXTURES_DIR="$D/speed"` 并指定测试 GOST。将 `agent.sh` 记录的临时 GOST 绝对路径换成本地已校验的同一工件路径。测速临时凭据和 ELF 不入库。多入口参数沿用第一阶段复现说明。真实网卡重放流程见 [bandwidth-accuracy.yml](../../../../.github/workflows/bandwidth-accuracy.yml)。
