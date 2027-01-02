# 第五阶段 B · 331 直升、混跑与回退

**已验证特定版本组合，禁止据此直接上线。** 生产只确认面板显示 v2.3.331，目标 Agent 2.2.232。还需确认生产镜像摘要、数据库类型及版本、实际节点架构、安装布局及运行中 Agent、FXP、GOST 的版本和散列。不要回传数据库、私钥或令牌。

## 版本与校验

- 实际旧包取自 [v2.3.331-port-engines-rc.23cc5339](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.331-port-engines-rc.23cc5339)，源码 23cc533979b34e03520d973e27650e8aa6a51acd。旧清单 SHA256 为 `5b3129164ff594a18f7c3f5e9f80beecb5fed3dd19954544c47207b2fecbf848`。14 项旧资产核验后另用当前交付工具核实原始源码包与 manifest。比对发布源码中的版本、数据库、Agent 和 FXP 入口文件与标签一致。旧镜像固定为 `ghcr.io/mingeven/forwardmax@sha256:68fa36b2c3f17ff8b281d708b2f8cc75c4e94f5bbb1d43f509d09e10960b957f`。
- 未发现同号远端标签。分配离线候选 **v2.3.334-quality-rc.cca5ee7e**，对应构建提交 `cca5ee7ece43b668d15e82d44cc5749407c133af`。后续提交仅动测试、文档构建和证据。未打标签、推 GHCR、发布 Release 或生成可投产的 SBOM 与签核清单。
- Panel 2.3.331 → 2.3.334，随包 Agent 2.2.232 → 2.2.234，FXP 2.2.125 → 2.2.127，GOST 3.2.6-forwardx.2 保持不变。保留 332、333 映射。旧 Agent 的基础接入不要求先升级。节点侧修复和新协议指标必须实装对应新组件，单升级主控不会改变旧数据面能力。旧记录仍按原始字段读取，不能拆出未记录的 UDP 流量。
- [工件索引](evidence/quality-phase-05b/candidate.json)列出双架构组件、Docker 配置 ID、压缩镜像摘要和 Actions ZIP 摘要。两端内置的六个二进制和许可证清单通过镜像内校验，导出后重新导入并核对配置 ID。下列 SHA256 适用于解压 ZIP 得到的 candidate.tar.gz。Actions 临时保留到 2027-04-01 UTC，下载可能需要仓库登录。镜像 ID、归档散列及 OCI 注册表摘要不可互换。

| 原生作业 | 离线镜像包 SHA256 | 范围 |
|---|---|---|
| [AMD64](https://github.com/mingeven/Forwardmax/actions/runs/53150604120/artifacts/18406865026) | f7f11ce672f6edd03693e2bc0d0811990c430f256282f98a3f0ddf056ca5221e | 原生 Docker、Panel、Agent、GOST TCP，另对同散列 FXP 运行混跑 |
| [ARM64](https://github.com/mingeven/Forwardmax/actions/runs/53150604120/artifacts/18406047214) | 163920ca2966ba573e8fe31f6aec570f7ca4f88f1d1262034c20963d113aa33d | 原生 Docker、Panel、Agent 和 GOST TCP 通过。FXP 仅构建与散列，未验证 ARM64 实际 UDP 业务 |

## 升级证据

1. 复现旧恢复工具拒绝 331→334。修复 d66f6d32 只为精确旧摘要和带源码修订号的 334 镜像增加路径。原校验、332 路径继续有效，错误摘要、空修订或 335 均被拒绝。另测损坏清单、危险路径与链接均拒绝。真实发布仍须独立核对目标来源。
2. [双架构原生作业](https://github.com/mingeven/Forwardmax/actions/runs/53150604120)各做四步。启动真实 331 并建立管理员、注册旧 Agent、创建 GOST 规则。停测试实例、封存 SQLite 和配置，调用恢复脚本提取到独立新卷。直接用 334 启动，连接历史 Agent。再从隔离主控 HTTPS 取得校验过的新组件，启动新节点，最后用原镜像、原卷和原节点二进制回退。四步均验证原账号、主机 ID、节点身份、成功同步及 IPv4 TCP 19888 → 19889 回显。每步有容器启停，不承诺该节点存量流跨进程存活。未执行生产主机 systemd 原地安装。
3. [AMD64 同时混跑](https://github.com/mingeven/Forwardmax/actions/runs/53151128146)重载已校验归档。2.2.232 和 2.2.234 同时有心跳。停隔离 Caddy 6 秒、恢复，再重启旧 Agent。新节点同一 TCP socket 10 次回显无异常，旧、新两方分别观察到 6、48 次成功同步。未测强停承载该流的实际运行时。
4. [SQLite 数据投影](evidence/quality-phase-05b/addresses.jsonl)用真实历史 schema 和合成行补测。331 的 14 张有种子数据的表包括用户、权限、主机、安装身份、隧道、规则、HTTPS、账本计数和监控。两入口地址 192.0.2.11、192.0.2.12，默认索引 1，端口 19888、19889 均保留。全库 97→99 表，新增主机配额计划和协议历史表。中断 DDL、回滚、重入、原快照复原和经 332 的表形状比对通过。另有 332 已有配额行的样本。未拿生产数据测试。
5. [MySQL 和 PostgreSQL](https://github.com/mingeven/Forwardmax/actions/runs/53150507108)用各自真实数据库服务和历史源码、合成数据。331 与 332 分别 14 / 15 张种子表，验证中断后恢复、重入、分步与直升结构一致、数据库原生导出恢复。见 db.mysql.txt、db.postgres.txt。不能把 SQLite 的事务回滚语义推广到 MySQL DDL。未在外部数据库上完成同一套历史 Docker 全业务流程。
6. [FXP 实传](evidence/quality-phase-05b/peers.csv)在独立 IPv4 命名空间交替 4 轮。331→334、334→331 和两组同版共 16 窗，每窗 2,100 包，7 Mbps。33,600/33,600 回包，每窗各向 2,625,000 B，一个 UDP 关联，所有观察边界无重复。使用发布包 2.2.125 和与 334 镜像散列一致的 2.2.127。最初校验器对旧版读取不存在的 udp 字段报错，保留 peers-original.txt。按旧版综合字节和新版分协议包数重读完全相同的原始日志通过，未伪造旧字段。
7. 三组 331→334、334→331、334→334 额外在双核亲和力下施加四个计算干扰进程，各测试 7→12→7 Mbps 共 5,350 包，均收齐，单 TCP 流各连续 110 次应答。该短测没有 1 GiB cgroup 保证。A 首轮 IV→VA 缺 566–573 号报文，入口有回程过期警告，本次未复现。不能证明全是同一超时或协议不兼容。完整混合负载另有[未归因缺口](QUALITY_05B_PERFORMANCE.md)。

## 受控投产预案

当前 **NO-GO**。以下是未来授权后的模板，变量缺少时中止。FMX_TOOLS 指向独立核验过的工具源码根目录，BUNDLE 指向以后签核的完整交付包。SUMS 必须来自独立审核的发行 SHA256SUMS 文件摘要，不能用本仓库的证据摘要、Actions ID、候选 Docker 配置 ID 或 latest 代替。候选未发布，以下命令不构成上线许可。

1. 核对镜像、架构、磁盘、当前备份恢复演练、真实数据库、反代和现场线路。主控备份会暂停管理，先冻结写入。SQLite 保存备份 ID、旧镜像、数据、密钥和代理配置。外部数据库必须在停止写入后独立做一致性 dump 并验证恢复，不能仅恢复面板。节点按[同机备份步骤](FINAL_HANDOVER.md#同一节点的备份与恢复)备份三组件、配置、服务和状态，禁止复制身份到其他机器。

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "${FMX_TOOLS:?}/scripts/forwardmax-delivery.sh" backup
```

2. 只在既有 Forwardmax Docker 安装布局和受审候选包适用时使用。安装入口与升级入口二选一，旧机禁止重装。先在恢复副本验证，按精确源提交、版本和注册表摘要审核。主控启动失败时不要反复写旧库。主控重启期间控制、监控有缺口，静态业务通常继续，租约策略要单独确认。

```bash
bash "${FMX_TOOLS:?}/scripts/forwardmax-delivery.sh" --candidate check "${BUNDLE:?}" "${SUMS:?}"
sudo bash "${FMX_TOOLS:?}/scripts/forwardmax-delivery.sh" --candidate install "${BUNDLE:?}" "${SUMS:?}" "${DOMAIN:?}" "${BIND_IPV4:?}" "${ADMIN_IPV4:?}"
sudo bash "${FMX_TOOLS:?}/scripts/forwardmax-delivery.sh" --candidate upgrade "${BUNDLE:?}" "${SUMS:?}"
```

3. 保持自动调度关闭。先确认旧节点仍在线，逐项比对主机 ID、端口、多入口、隧道、额度、账本和监控。先一台已排空备用出口，再一台测试入口，分批核对 Agent 与实际运行的 FXP 散列。PANEL 为原配置 HTTPS 地址，安装脚本散列来自当前源码及旧工件比对，交付时须再核对主控所供脚本。节点升级可能替换运行时并重启进程，在维护窗执行。若 FXP 进程仍加载旧文件，先排空，禁止为刷新版本重启全组。

```bash
sudo bash "${FMX_TOOLS:?}/scripts/forwardmax-agent-delivery.sh" upgrade "${PANEL:?}" 2.3.334 09bf84648fbefbd035570fe61b7bc0ac4f20644ee06591f8aece351776fa7f81
sudo bash "${FMX_TOOLS:?}/scripts/forwardmax-agent-delivery.sh" status
```

4. 发现认证漂移、规则缺失、异常中断、丢包、重复扣量或无上限增长即停止扩大。保存失败现场及新增账本，先排空并按前述同机步骤逐机回退变更节点，再将主控恢复到备份对应版本。升级后新写入的数据不自动合并，必须对账。外库停写还原旧快照后再启动对应镜像，不能用旧程序直接连接新 schema。仅原安装器同机 SQLite 快照适用以下命令。

```bash
sudo bash "${FMX_TOOLS:?}/scripts/forwardmax-delivery.sh" rollback "${BACKUP_ID:?}" && sudo bash "${FMX_TOOLS:?}/scripts/forwardmax-delivery.sh" status
```
