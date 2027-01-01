# 工程质量第五阶段 A 证据索引

所有流量都由临时测试进程生成。未读取任何生产配置。原始失败、观察器缺口、人工故障和未发出预算均保留。统计脚本正常退出只代表可以复算。业务判定见 [主报告](../../ENGINEERING_QUALITY_PHASE_05A.md)、[分组实传](../../QUALITY_05A_SPLIT.md) 和 [Q13](../../QUALITY_05A_Q13.md)。

## 验证已有证据

从仓库根目录运行。校验清单相对本目录。复算持续负载与短测时保留第三、四阶段的脚本与历史归档。验证附加限流试验涉及比较 Git 对象，需完整历史。

```bash
set -e
P=docs/project/evidence/quality-phase-05a
S=scripts/quality-phase-05a
(cd "$P" && sha256sum -c SHA256SUMS --quiet)
python3 "$S/reduce.py"
python3 "$S/windows.py"
python3 "$S/q13.py"
python3 "$S/split_report.py"
python3 "$S/throttle_report.py"
(cd "$P" && sha256sum -c SHA256SUMS --quiet)
```

- `runs.json` 为 GitHub 运行号与代码提交。`*.meta.json` 中的摘要来自作业端。原始载荷由 Actions 生成，按序重组注解并复核完整归档 SHA256。CI 失败也保存结果。
- `III.manifest`、`IV.manifest`、`VA.manifest`。每份记录原始 Git 提交和 plain、prof、queue 三个二进制的 SHA256。plain 来自导出的 FXP 模块，prof 仅加入本地 pprof 采样，queue 仅用 Go overlay 增加逐阶段原子计数。CI 使用 Git 工作树构建时会带入 VCS 元数据，不能用归档版 SHA 直接替代。持续负载还增加了运行时观测钩子。
- `profile/{III,IV,VA}` 保存独立入口、出口 CPU 与 alloc profile、天然 GC 与内存快照、采样窗口日志和摘要。用 `go tool pprof -top -cum -nodecount=200 "$P/profile/IV/"*.cpu` 或 `go tool pprof -top -alloc_space "$P/profile/IV/"*.alloc` 查看。内存采样率 8192，没有强制 GC。时间从子进程初始化算起，9.5 秒后停止。为积累样本，原 300 tick 的负载重复三次，保持每个 tick 的发包节奏。`profile/paired.log` 为八组正反序定核对照，`socket.txt` 为多次 50000 操作的非定核微测。`sys-*.txt` 仅记录系统调用汇总，不捕获载荷。
- `shared-historical.csv` 来自[第四阶段归档](../quality-phase-04/contention.tgz)。`shared.csv` 来自本轮 `contention.tgz`。原始目录 before、after、final 的实际版本见 CSV 的 version 列，奇数轮无额外工作进程。抓取缺失时保留客户端收发数，逐跳缺口留空。只在无重复的同口径阶段比较连续序号。
- `trace/` 为双 CPU 亲和力、同组争用诊断，不能代替 2 CPU 配额结果。`*.queue` 为两个进程的原子计数读数。每条消息可对应多个加密分片，队列按逻辑数据报统计。accepted 包含替换成功的报文，须扣除被淘汰的旧包。不可把入队成功同时当作已发出。`queues.csv` 复核各阶段守恒，原始阶段明细含过期、拒收、关闭、写失败等计数。`*.cpu` 在此目录是外层 cgroup 的前后 CPU 读数。
- `compat/` 文件名按入口、出口排列。首次在 IV-VA 停止，保留前三组。repeat 前缀是完整复测，trace 前缀为带队列计数的诊断。每条日志包含实际 socket、序号缺口、延迟、系统统计、监控读数与断言。首次缺失的序号为 566–573。
- `split.tgz`、`throttle.tgz` 包括构建信息、每个窗口的 cgroup、序号缺口闭区间、发流与回包、监控、socket、队列和 CPU 数据。CSV 中 submit 至 receive 八列为首次出现缺口的报文数，与 shared.csv 的各阶段实收列含义不同。观察器漏采时不做逐跳推断。
- `final{600,900}.jsonl.gz` 为两套独立运行机上的持续窗口。`*.summary.json` 中资源数组依次为首样、活动期峰值、活动期末、停流 16 秒后。进程按容器和可执行文件归组，CPU 百分比以单核 100% 计。主控重启时丢弃不连续 CPU 差分。命名空间重传包含管理流量。
- `dual.log.gz` 覆盖两对 veth 与独立客户端网络空间。`idle.log.gz` 使用真实会话超时。`race.log.gz` 含模块校验和全量 race，`linux-build.txt` 是 Linux amd64/arm64 静态构建记录，未作为发布工件。

## 本地复现实验

仅在有 Go 1.24.13、iproute2、iptables、strace 的一次性 Linux 环境运行。要求支持私有 user/net namespace。D 应为新建空目录，当前 checkout 的 forwardx-fxp 树应为 3eaae12f6422049f7afd8217d5b5c5c3d83e143b。请在临时克隆中复现，避免覆盖原证据。各命令独立记录退出码，不能用重跑覆盖已有结果。

```bash
export D="$(mktemp -d)" GOMAXPROCS=2
S=scripts/quality-phase-05a
bash "$S/profile.sh" III IV VA
bash "$S/socket.sh" VA
bash "$S/paired.sh"
bash "$S/trace.sh"
PREFIX=repeat- bash "$S/compat.sh"
BUILD=queue PREFIX=trace- PAIRS='IV-VA VA-IV VA-VA' bash "$S/compat.sh"
S=scripts/quality-phase-04 bash scripts/quality-phase-04/dual.sh "$D/VA/plain"
mkdir "$D/idle" && cp "$D/VA/plain" "$D/idle/fxp"
D="$D/idle" QA_ENGINE=fxp unshare -Urn bash -ec 'ip link set lo up; "$D/../lab/agent.test" -test.run "^TestIdle3$" -test.timeout=350s -test.v'
(cd forwardx-fxp && go mod verify && go vet ./... && unshare -Urn bash -ec 'ip link set lo up; ip addr add 11.77.0.1/32 dev lo; ip addr add 11.77.0.2/32 dev lo; FORWARDMAX_TEST_PUBLIC_NETNS=1 go test -count=1 -v -race ./...')
```

初始 `socket.sh IV` 在改业务代码前执行。如需复测，先切到第四阶段独立工作树并复制 socket.sh 与 socket.go.txt。双网卡 NAT 规则及公有形式的测试地址只存在于无外联的临时命名空间中。GitHub 分组作业的配额、构建与原始断言详见 `.github/workflows/quality-va*.yml`。
