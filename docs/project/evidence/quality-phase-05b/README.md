# 第五阶段 B 证据索引

从仓库根目录用完整 Git 历史复算。先验证归档。五个历史目录的校验条数见 retained.txt。报告见[结论](../../ENGINEERING_QUALITY_PHASE_05B.md)、[性能](../../QUALITY_05B_PERFORMANCE.md)、[升级](../../QUALITY_05B_UPGRADE.md)。

```bash
set -eu
P=docs/project/evidence/quality-phase-05b
S=scripts/quality-phase-05b
(cd "$P" && sha256sum -c --quiet SHA256SUMS)
python3 "$S/candidate.py"
python3 "$S/compare.py" > "$P/compare.txt"
python3 "$S/review.py" > "$P/review.txt"
python3 "$S/windows.py"
python3 "$S/peers.py"
(cd "$P" && sha256sum -c --quiet SHA256SUMS)
```

- runs.json 固定本轮运行 ID、结论和提交。evidence.py 从已完成作业的 checks 注释取回数据。CI 完整日志重定向在本环境下载失败，未保存带签名的下载地址。meta.json 记录 CI 步骤和摘要。只对带生产者摘要的文件声明端到端复核，其他本地摘要用于后续防改动。
- 331.sha256、331.json、331-files.txt、source.txt、check-331.txt 与 scripts.txt 覆盖真实旧包和脚本。restore-before / after 验证版本拒绝与放行边界。recovery.txt 记录不安全归档拒绝测试。两份 manifest.txt、staged.txt 及 images.json 对应原生归档和四步运行，candidate.json 是离线工件索引。mix.mixed.txt 对应第二台旧节点、控制断开及复连。外库和 SQLite 证据分别为 db.*.txt、sqlite.jsonl 与 addresses.jsonl。测试数据全部合成。
- split、matched、active 的 tgz 内含 build.txt 和逐窗 split.jsonl。三组对应 f74b9bb7、bf4510e6、0dd170a7 的实验夹具，复跑须使用各自的 Git 快照。复算程序对比原始二进制摘要、负载、序号、配额及真实路径计数。*.csv 中以阶段命名的列为首次缺口数，flags 为空才满足原断言。compare.txt 给各组中位数，review.txt 给分段归因及 GC 等。
- final600.jsonl.gz 为未通过的完整窗口，diag.jsonl.gz 是单独的 175 秒队列诊断。后者没有运行第 190 秒以后的事件，不能当作重跑通过。compat 存 16 窗 FXP 混跑压缩原始日志及外层资源快照。peers-original.txt 保留旧结构读取失败。三份版本对 jsonl 和 txt 为额外受压及恢复记录。peers.sh 和 pressure.sh 仅在无上联网的独立测试机运行，D 指向临时目录，D/old 需有经核实的原始清单和 AMD64 FXP。
- ci.report.raw.gz 保留原返回报告，ci.report.txt 去除行尾空格，保留全量检查各命令退出值。local-tests.json 仅保留隔离复现的用例名、位置和数量，防止完整测试输出夹带环境变量或模拟凭据。recheck-truncated.txt 是平台截断的首份复测通知，不作为校验成功证据。分段复测见 retest.report.gz。SHA256SUMS 只覆盖本目录证据，不是发布清单。
