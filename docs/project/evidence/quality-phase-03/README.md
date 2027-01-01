# 第三阶段证据索引

[主报告](../../ENGINEERING_QUALITY_PHASE_03.md) · [UDP](../../QUALITY_03_UDP.md) · [持续负载和探测](../../QUALITY_03_WINDOWS.md) · [探针源码](../../../../scripts/quality-phase-03) · [第二阶段原始记录](../quality-phase-02/README.md)

在仓库根目录先复核存档。Node 22、Python 3.11+，离线即可完成。校验脚本检查两轮失败是否被如实保留。它的成功不代表网络验收通过。

```bash
set -euo pipefail
P=docs/project/evidence/quality-phase-03
S=scripts/quality-phase-03
for d in quality-333 quality-phase-02 quality-phase-03; do
  (cd "docs/project/evidence/$d" && sha256sum --strict --quiet --check SHA256SUMS)
done
python3 "$S/summarize.py"
node "$S/check.mjs" | diff -u "$P/trace-checks.txt" -
(cd "$P" && sha256sum --strict --quiet --check SHA256SUMS)
tar xOf "$P/udp-gost.tgz" records/gost-steady.log | grep '^{' | jq '{stages,meter,queues,sockets}'
gzip -dc "$P/window600.jsonl.gz" | jq -c 'select(.stage=="flow-results") | .flows[]'
```

## 取证位置

- [actions.json](actions.json) 固定各次作业的真实提交、起止时间、状态和链接。Actions 检查注释包含 CI 侧生成的压缩分片和 SHA256。若仍在保存期内，使用 `python3 scripts/quality-phase-03/collect.py 作业ID 文件前缀` 按 *.meta.json 中的 job 重取。脚本先还原和验证再落盘。*.meta.json 保存核验的原始摘要和有输出的二进制哈希。复核已入库的 17 份对应数据不需要 GitHub 下载权限。目录内没有镜像、大型二进制、数据库或注册材料。
- [窗口作业](https://github.com/mingeven/Forwardmax/actions/runs/53002074147)对应 `9b4ec524`。window600/900.jsonl.gz 为未删改的结构化原始记录。summary600/900.json 是离线计算的视图。process 数组按首样本、发流期间峰值、停发末、再过约 16 秒排列。缺少的 Go 读数用 null。原始 go 七项依次为 Unix 秒、HeapAlloc、HeapInuse、StackInuse、协程、NumGC、PauseTotalNs。kernel.tcp/udp 四项为各命名空间表内发送队列总量、接收队列总量、最大单接收队列、可见 UDP drops 总和。traffic 每流记录发送、接收、断开和错误。时钟由各机器提供，不对齐不同 runner 的绝对时间。
- [首次预检](https://github.com/mingeven/Forwardmax/actions/runs/53003961376)对应 initial-udp-*，错误读取根 cgroup，未发包。[第二次预检](https://github.com/mingeven/Forwardmax/actions/runs/53004348552)对应 permission-udp-*，实际资源组核对完成但文件权限阻止执行，未发包。重取这些作业时先在独立副本按 udp-引擎 命名，再加预检前缀，防止覆盖正式记录。
- [最终短程作业](https://github.com/mingeven/Forwardmax/actions/runs/53004646152)对应 `bcf572b3` 和 udp-{direct,gost,guard,fxp}.tgz。每包有六个工况日志、status 及 cgroup 内存事件。每个 status 的第三列为退出码。零缺包要求不变，停读负对照失败也会使整个引擎作业为红。local-udp.tgz 是早期 24 轮，local-alias 是加记来源后的 FXP 辅地址稀疏轮，local-primary 是 FXP 主地址对照，local-limiter 是 Guard 超额限速对照。CSV 汇总完整 57 轮，空字段表示不适用或无法计算。queues 每端口三项为最大 TX、RX、drops。sched 为线程运行与等待纳秒、时间片计数合计。
- Outage.txt 保留有问题的 sysfs 读数，recheck-outage.txt 为修正后的故障复核。Port.txt、udp-port.txt 为原生 GOST 反例，ports.txt 为 SQLite 面板调用。idle-*.txt 使用真实空闲期限，hol.txt 是延迟注入。recheck-default / buffered 复用第二阶段负载。q17.txt 只增计时，review1.txt 为 SQLite、授权和依赖计时，fxp-review / watcher 是 race 运行。accounting.txt 为主控专项。snmp.txt 和 trace-checks.txt 是测试解析器对照，不是新网络运行。
- [外部数据库](https://github.com/mingeven/Forwardmax/actions/runs/53002945665)对应 mysql.txt 和 postgres.txt。[封闭网络分批升级](https://github.com/mingeven/Forwardmax/actions/runs/53003229477)对应 staged.txt。故障注入日志与复原断言一并保存。确切容器、环境和运行方式见 `.github/workflows/quality-{db,upgrade,window,udp}.yml` 对应提交。CI 仅由本专项分支对应工作流文件变更触发，文档提交不启动负载。

## 本地复现

只在专用 Linux 测试机执行。依赖 Go 1.24.13、Node 22、锁定依赖、iproute2、可用用户及网络命名空间。原始本地测试 CPU 配额 4 核、32 GiB、Swap 上限 max，不能代替 CI 的受限组。每次使用新空目录。以下诊断包含故意触发的失败，逐段核对退出码和日志。保留独立临时目录供取证，切勿将二进制、原始凭据或数据库提交到仓库。

```bash
export R="$PWD" S=scripts/quality-phase-03 D="$(mktemp -d)" GOMAXPROCS=2
gh release download v2.3.333-monitor-rc.639abc97 -p forwardx-runtime-linux-amd64 -O "$D/gost" &&
echo "232a3bd87722085d213f716358ead57ae08e64b903e35b7b520d2f4402547b41  $D/gost" | sha256sum -c - &&
chmod 700 "$D/gost" &&
python3 "$S/prior.py" && bash "$S/compile.sh"
```

```bash
bash "$S/run-udp.sh" udp
ENGINES=fxp PROFILES=sparse bash "$S/run-udp.sh" alias
QA_PRIMARY=1 ENGINES=fxp bash "$S/run-udp.sh" primary
ENGINES=guard PROFILES='pair shape' bash "$S/run-udp.sh" limiter
run_quality_lab() {
  unshare -Urn bash -ec 'ip link set lo up; exec "$D/agent.test" -test.v -test.timeout 350s -test.run "$1"' _ "$1"
}
run_quality_lab '^Test(Port3|UDPPort3|Outage3)$'
for kind in gost guard fxp; do QA_ENGINE="$kind" run_quality_lab '^TestIdle3$'; done
FM_ECHO_DEFAULT=1 run_quality_lab '^TestQualityLoad/(udp|mixed)$'
run_quality_lab '^TestQualityLoad/(udp|mixed)$'
Q17=1 python3 "$S/prior.py" && bash "$S/compile.sh" && run_quality_lab '^TestQualityLoad/(tcp|udp)$'
```

早期的 UDP 24 轮没有 clientWireSources，原版本见 `28e84c70`。其后保留同一流量模型并增加该字段。独立复现慢新会话只改临时覆盖层，业务工作树不变。

```bash
python3 "$S/hol.py" &&
(cd agent && go test -overlay "$D/hol.json" -c -o "$D/hol.test" .) &&
unshare -Urn bash -ec 'ip link set lo up; exec "$D/hol.test" -test.v -test.count 3 -test.timeout 15s -test.run "^TestHOL3$"'
node --import tsx "$S/ports.mjs"
node --import tsx "$S/review.mjs"
node --import tsx --test server/{agentTrafficRoute,trafficBatch,trafficAccountingBatch,monitoringEncoding}.test.ts
(
 cd forwardx-fxp
 printf '{"Replace":{"%s/quality_slow_test.go":"%s/slow-fxp.txt","%s/quality_watcher_test.go":"%s/fxp-watch.txt"}}\n' "$PWD" "$R/$S" "$PWD" "$R/$S" > "$D/fxp.json"
 go test -race -count=1 -overlay "$D/fxp.json" -v -run '^Test(QualitySlow3|Watch3|IsolatedTCPExit|TrafficBatchRetains|TrafficRequestFailure)' .
)
```

复测读数随 CPU 调度、内核队列上限、随机端口和进程启动顺序变化。不要替换原始样本或修改失败阈值。保留原始二进制摘要，重新编译的覆盖层不保证与早期提交字节相同。
