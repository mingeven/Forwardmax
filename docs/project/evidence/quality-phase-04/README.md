# 第四阶段原始证据与复核入口

[审查报告](../../ENGINEERING_QUALITY_PHASE_04.md) · [性能表](../../QUALITY_04_WINDOWS.md) · [测试源码](../../../../scripts/quality-phase-04) · [第三阶段](../quality-phase-03/README.md) · [运行清单](runs.json)

## 离线复核

仓库根目录执行，使用 Python 3.11+。不访问网络，不启动转发器或压测。这里验证已有记录和结论一致。保留所有失败，不会把失败的网络断言变成通过。

```bash
set -euo pipefail
S=scripts/quality-phase-04
P=docs/project/evidence/quality-phase-04
for d in quality-333 quality-phase-02 quality-phase-03 quality-phase-04; do
  (cd "docs/project/evidence/$d" && sha256sum --strict --quiet -c SHA256SUMS)
done
python3 "$S/reduce.py" | diff -u "$P/reduce.txt" -
python3 "$S/windows.py"
python3 "$S/verify.py" | diff -u "$P/trace-checks.txt" -
python3 "$S/check-ports.py" | diff -u "$P/ports-marker-check.txt" -
(cd "$P" && sha256sum --strict --quiet -c SHA256SUMS)
git diff --exit-code -- docs/project/QUALITY_04_WINDOWS.md
```

CI 在上传前对测试归档生成 SHA256。collect.py 从指定作业的检查注释恢复分片，先校验再保存。每份 .meta.json 记录作业号、摘要和可用的构建指纹。摘要只能说明内容一致，不能充当发行签名。复核前不必再次下载。重新拉取时使用单独副本，避免覆盖原始文件。

## 运行与文件对应

| Actions | 记录 | 实际状态 |
|---|---|---|
| [53069933669](https://github.com/mingeven/Forwardmax/actions/runs/53069933669) | before600、before900 | 通过 |
| [53070937051](https://github.com/mingeven/Forwardmax/actions/runs/53070937051) | after600、after900 | 通过 |
| [53072206493](https://github.com/mingeven/Forwardmax/actions/runs/53072206493) | final600、final900 | 通过 |
| [53070937146](https://github.com/mingeven/Forwardmax/actions/runs/53070937146) | udp-引擎-版本.tgz、[逐跳表](datagrams.csv) | 失败，原始 48 例中 16 例暂停接收、1 例 FXP 突发未达零缺失 |
| [53071788475](https://github.com/mingeven/Forwardmax/actions/runs/53071788475) | pairs.tgz、[两版交替](fxp-pairs.csv) | 失败，发生真实缺包 |
| [53072206291](https://github.com/mingeven/Forwardmax/actions/runs/53072206291) | triples.tgz、[三版交替](fxp-triples.csv) | 失败，应用收齐，抓包观察器漏记 |
| [53102970462](https://github.com/mingeven/Forwardmax/actions/runs/53102970462) | contention.tgz、[注入与对照](fxp-contention.csv) | 失败，有无额外 CPU 压力均有实际缺包 |
| [53072359550](https://github.com/mingeven/Forwardmax/actions/runs/53072359550) | recovery.tgz、[故障恢复表](q13.csv) | 通过，含回环隔离地址授权、真实 iperf3、GOST 和 INET_DIAG |
| [53071721308](https://github.com/mingeven/Forwardmax/actions/runs/53071721308) | mysql、postgres、ack-mysql、ack-postgresql、ack-switch | 通过，包含故意抛出的迁移中断和恢复 |
| [53071721294](https://github.com/mingeven/Forwardmax/actions/runs/53071721294) | [旧节点、分批更新及回滚](staged.txt) | 通过，合成环境 |

- 持续测试的 .jsonl.gz 为原始事件，.summary.json 为汇总。retransIntervals 每行是开始秒、结束秒和各网络空间 TCP 重传增量，跨主控重启用 null。进程资源数组依次为首次、峰值、结束、停流后 16 秒，Go 覆盖层首次未采到时留空。res.isolated.queues 中按网络空间保留非空 UDP 队列或 drops 的样本，字段为 inode、本地端口、对端端口、发送队列、接收队列、drops。各组作用域数组为核数、内存上限、Swap 上限、累计 CPU 微秒、累计限流次数、当前内存。
- 短程日志中 stages 含每段的序号结果。queues 是各本地端口的发送、接收队列和 drops 峰值。ss 文本可核对 socket 内存。端口复用、短命 socket 和观察器丢帧限制精确归因。queueWarnings、expiredWarnings 是限频日志出现次数。extraWorkerCpuSeconds 来自注入进程的进程 CPU 时钟。
- [端口冲突初测](ownership-before.txt)、[遗留标记初测](marker-before.txt)、[原独立端口断言](ports-marker.txt)以及第三阶段同名序列保留。测试机无权写 /var/log/forwardx-agent 的警告已保留。Q13 本地轮次保存测试标准输出，权限告警也见 marker-after.txt。CI 的 recovery.tgz 合并标准输出与错误输出，记录控制用例和两版各八轮数据。
- dual-before.txt.gz 为最初回显放大样本。之后 dual-before-pair、dual-after-pair 和 dual-final 使用严格的长度、来源和计数断言。ordinary.txt.gz 为 Q12 普通数字 IPv4 拨号试验。q13.csv 中 initial 为本地三轮，alternate 为五轮，CI 为交替顺序八轮。detectedUs 为两目标均标失效，recoveryWaveUs 为重新监听后首批请求全部完成，均取每轮值的中位数。
- [SQLite 等待](locks-after.txt)、[历史与授权复核](review-after.txt)、[丢应答重启](ack-final.txt)、[慢上报](slow-fxp.txt)保留。ack-unconfigured-quota.txt、ack-wrong-row-expectation.txt 记录未配置额度、误判生产者记录数的两次夹具失败。未修改计费接口以使测试通过。

## 必要时重现局部用例

仅在授权的 Linux 隔离测试机执行。使用仓库的 Go 和 Node 工具链。以下命令创建独立网络命名空间、虚拟接口和临时 DNAT 规则。若缺少 userns、veth、nsenter 或 iptables，停止该项，勿将脚本拆开在宿主执行。

```bash
set -euo pipefail
export D="$(mktemp -d)" S=scripts/quality-phase-04 T=scripts/quality-phase-03 GOMAXPROCS=2
cp "$S/ordinary.go.txt" "$D/ordinary_test.go"
bash "$T/compile.sh"
bash "$S/dual.sh" "$D/fxp"
bash "$S/dual.sh" guard
node --import tsx "$S/locks.mjs"
node --import tsx "$S/ack.mjs"
node --import tsx "$T/review.mjs"
(cd agent && go test -race -count=1 -run '^Test(Failover|TrafficIdentity|GostTraffic)' .)
(cd forwardx-fxp && go test -race -count=1 -run '^Test(UDP|FXPUDP|IsolatedTCPExit)' .)
```

对应完整运行配置使用 runs.json 中各次 headSha 的工作流。首轮基线的业务代码来自 fdf7ab33，测试覆盖层和驱动由第四阶段提供。所有测试二进制及注入镜像仅供实验，不可用于真实升级。
