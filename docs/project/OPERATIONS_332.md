# ForwardMax 2.3.332 运维和体验专项

## 阶段零 · 2026-12-15

从远端 feature/restore-port-forward-engines 的 bf371eeb2edb069e4e9988f575847c8b0c66bb3d 创建 feature/operations-332。Git 和 Releases 都指向 [2.3.331 RC](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.331-port-engines-rc.23cc5339) 的 23cc533979b34e03520d973e27650e8aa6a51acd。之后的提交只涉及交接、验收与部署说明。审查时无 2.3.332 标签。上一版 [Actions](https://github.com/mingeven/Forwardmax/actions/runs/47976942283) 成功，91 项历史专项见 [六引擎记录](PORT_FORWARD_ENGINES.md)。Agent 2.2.232、GOST 3.2.6-forwardx.2、FXP 2.2.125 继续沿用。

在原代码上用 Node 22.23.5 和 pnpm 10.28.1 跑 11 个测试文件。62 项中 55 通过、7 失败、0 跳过。失败集中在 RuleEntryAddresses 的旧 DOM、IPv6 与直接编译截取的 TS 代码，详见原始 baseline.tap。交付时复查同一组。历史偶发的 GOST 重置未在上一轮复现。PO0 每规则独立 SNAT 与真实运营商线路仍未验收。

- [旧编号表](STABILITY_UX_330.md) 中 UX-001～003 对应分开复制地址和端口，定位是 UX-012～015，最高编号 UX-021。源码及历史文档中未查到 UX-022 的独立定义，不推定编号含义。
- 定位已有 ipapi.co 和持久缓存。单源 429 会全局冷却，异步结果缺少手工锁定。多入口已有 clientEntryAddresses。原 DDNS 的默认开关和故障转移分支需要同时审查。
- 原有 host_traffic_counters、流量策略、通知服务与隧道更新可以复用。把新额度写入旧停机阈值有影响业务的风险，须隔离策略。
- SQLite、MySQL 和 PostgreSQL 通过 dbSchema.ts 增量建表加列和 migration.ts 迁移。SQLite 原先吞掉所有 ALTER 错误。外部数据库的 DDL 和物理备份不能套用 SQLite 结论。
- 现有 install-forwardmax-lab.sh、forwardmax-delivery.sh、Caddy 模板和离线包已具备摘要安装、首次访问限制、停机备份和恢复基础。缺少不依赖源码目录的版本选择、异机导入和失败保护。面板说明源文件为 client/src/help/manual.ts。
- [2.3.329 定向回滚](TARGETED_ROLLBACK.md) 撤下 REALITY 和 Hysteria2 的创建及执行，2.3.331 仅保留历史数据、旧节点退役与端口保护。延续这些保护。不能把历史数据保留写成新建加密入口已通过。本轮不启用生产操作。

## 需求追踪与验收范围

| 需求 | 实现与入口 | 测试及环境 | 验收边界 |
|---|---|---|---|
| FM-332-01 地理定位 | `hostGeo.ts`、`hostGeoProviders.ts`、主机编辑和系统设置。保留 SQLite/MySQL/PostgreSQL 缓存表，新增城市、来源和状态。可选择启用 ipinfo.io | `hostGeo.test.ts` 在临时 SQLite 模拟 429、IPv4 TLS 请求、缓存过期、备用返回无数据和手动位置 | 外部服务真实账户和地区准确性需要现场核对 |
| FM-332-02 客户端入口 | `clientEntryChoices`、端口资源、规则、隧道的可空覆盖字段。已有客户端入口库继续适用 | `operationsFeatures.test.ts` 与 `RuleEntryAddresses.test.tsx` 覆盖域名和多 IPv4、默认回退、选择、清空、历史和独立复制 | 真实三网、IEPL 和 PO0 |
| FM-332-03 自动解析 | 转发组前后端默认关，更新保留旧选项，发送前复查授权、开关与目标。仅变更 IPv4 A | `hostMultiIp.fixture.ts` 的隔离服务请求录制覆盖授权开启、BOTH 历史、失败重试和禁用不写；`forwardGroupDdns.test.ts` 补查组解析 | 真实 Cloudflare、腾讯云等账号 |
| FM-332-04 额度与出口替换 | 编辑主机 → 流量额度，单张网卡累计字节。链路管理 → 隧道 → 批量替换出口，一次最多五条，有独立回滚点 | `operationsFeatures.test.ts` 用实际 SQLite 检查跨月、计数代次、校准、旧预览拒绝、规则保留、配置应用及回滚。旧停机和流量用例回归 | 供应商账单对照、实际通知送达、运营商路径以及真实业务连接 |
| FM-332-05 安装与维护 | Actions 发行的 `forwardmax.sh`、原 Standalone/Shared 工具和维护锁。清理只处理逾期临时文件，全部已封存回滚备份与镜像保留 | `test-forwardmax-ops.sh`、`test-lab-host-policy.sh`、`test-lab-shared-compose.sh`、`test-lab-maintenance.sh`。可单独执行 `forwardmax.sh check` | 裸机 Docker 首装、公网 ACME、真实 X-UI 同机升级需要独立授权环境 |
| FM-332-06 备份与恢复 | `install-forwardmax-lab.sh`、`forwardmax-recovery.py`，SQLite、部署和镜像元数据校验，跨机保留目标环境差异 | `test-lab-recovery.sh` 以两个独立目录测试 SQLite 复制、损坏备份、非法路径和链接。容器回归独立于数据库目录测试 | 跨服务器 HTTPS、公网 DNS 切换、旧主控停机确认与 Agent 重连。外部数据库用独立原生备份 |

### 计量与运维口径

- 额度使用已认证的单网卡累计字节差，Agent 2.2.231 起提供所需的独立样本。断线跨周期、网卡变化或计数器归零时提示部分计量。天级预测要求最近七个完整天与新鲜数据。该网卡上的其他业务同样计入，和服务商账单可能不同。
- 当前候选沿用 Agent 2.2.232。已有符合要求的节点可保持这个版本。面板小于 2.3.332 的兼容和回滚按具体发布与数据库备份判断。
- 手动出口替换仅支持可确认的固定出口拓扑，复查在线性、协议、端口、Agent 版本和旧配置。应用成功表示配置已提交。线下连通性需要真实客户端验证，受影响的普通 TCP 会话可能要重新连接。
- 管理员地理位置与流量额度为后台权限。备份可能包括代理密钥、账号和 Agent 身份。应在独立的加密存储中保留。备份中的反向代理配置只用于参考，目标主控使用自己的端口、管理白名单和 TLS 配置。

### 已取得的本地证据

- Node 22.23.5 与 pnpm 10.28.1。临时 SQLite 测试与模拟供应商 HTTP 请求位于独立环境。
- 旧候选入口核验用官方 GitHub 元数据、公开源码归档与审核 SHA256SUMS 摘要成功匹配到 v2.3.331 RC 的镜像引用。该核验未安装服务器。
- `scripts/test-operations-332.sh` 汇总核心专项。Actions 单独生成类型检查、双架构镜像、外部数据库迁移、HTTPS 代理和资源对比记录。发布须核对同一源码 SHA。

## 本地验收结果

| 检查 | 结果 | 原始证据文件 |
|---|---|---|
| 2.3.331 基线专项 | 55 通过，7 个历史界面断言失败 | baseline.tap |
| 2.3.332 专项 | 91 通过，0 失败，0 跳过 | final-local.tap |
| 补充兼容回归 | 69 通过，0 失败，0 跳过。与上项测试有重叠 | compat-regression-final.tap |
| 原版权限断言复现及修订 | 2.3.331 拒绝操作时先触发六引擎保护。更新断言后验证原工具、资源归属和原授权检查 | authorization-baseline.tap、authorization-fixed.tap |
| SQLite 和安装器 | 备份、坏包拒绝、异常配置回滚、预备恢复、清理预览与执行通过。自动清理保留全部已封存回滚工件 | recovery.log、maintenance-staged.log、ops.log |
| 构建和前端 | TypeScript、前后端构建、本地真实 Chromium 登录和帮助加载通过。保存 500 GB 月额度和 100 GB 校准值，页面更新至 20.0%。移动端打开出口替换弹窗 | build.log、browser.log、332-host-quota.png、332-choose-exit-mobile.png |
| 正式渠道选择 | 未指定版本时核验到原正式版 v2.3.314。明确指定时核验到 v2.3.331 候选标签 | stable-selection.log |
| 云端环境限制 | 本地 Docker 新建 VFS 容器时磁盘不足。测试数据库改用顺序运行复测通过，双架构镜像和 Docker 压测交给 GitHub Actions | 本地空间检查、final-local.tap |

[安装与迁移命令](OPERATIONS_332_DEPLOYMENT.md)。真实 X-UI 同机公网上线、受托管专线、真实生产流量、计费账单对照及两台独立服务器迁移仍需现场验收。仅在隔离容器间完成的检查按实际测试范围记录。

## 候选验收中的复测记录

- 源码 `6e01366` 的首次 CI 中，GOST 维护检查观察到一条已有连接提前关闭。另一次 262144 字节双向收发的累计流量在等待窗口内仍为零。相同源码的第二次运行通过该专项。先前失败原因未确认，保留首轮说明与工件链接。[CI 记录](https://github.com/mingeven/Forwardmax/actions/runs/49568255263) · [首次失败证据](https://github.com/mingeven/Forwardmax/actions/runs/49568255263/artifacts/16894987605)
- 恢复取证修正了两个测试假设。Docker 和 PID 进程采样改为读取 PID 与 RSS。Caddy 的 Agent 控制请求按实际的 TLS `POST /api/sync` 记录验证，并检查原主机记录 ID 和真实 TCP 回显。修正后复用先前构建的镜像完成两个独立 SQLite 卷的恢复，正式候选仍以自己的镜像和 CI 为准。[复用镜像的恢复验证](https://github.com/mingeven/Forwardmax/actions/runs/49572312795)

## 候选发布与最终验收

| 工件 | 核验值 |
|---|---|
| 候选发布 | `v2.3.332-ops-rc.1a7530e1` |
| 源码 | `1a7530e1750c8a41bf6856b858050522e13409c2` |
| 固定 OCI 引用 | `ghcr.io/mingeven/forwardmax@sha256:05e771114a58f3577587fd6f0a9c4d5a7cd779271561780b1c06c15186a47d55` |
| AMD64 镜像清单 | `sha256:a1fed71d6304b77d60e5ea35f9059525165f174832d0d9e62bd3a7e78d39d7cd` |
| ARM64 镜像清单 | `sha256:b0ac8af2bbc5a13cffffd9d66fc553b1dbbf8eb03682b2825662bb8b3dcdc90c` |
| `SHA256SUMS` | `13f29aa479f234b486193e8be573153f11b3f5024210fa6e3c0b817c6f2c6f67` |
| `forwardmax.sh` | `bec928c9ccd6d1997a812cbed7ae8814a4b1278c70a96813c64c72ba606c9b0a` |
| `forwardmax-linux-amd64.tar.gz` | `ddc62cff327ca0a5da17661d4b9aa42e70eb30693ecd0ed64628d927e739f39b` |
| `forwardmax-linux-arm64.tar.gz` | `47d90eeb581fa9a0b6d310b81774bd198e2a37675cf962bd15b59ceb83de4a04` |

Git 标签、发行清单、Actions 和 OCI 索引已交叉核对。31 个工件的 GitHub 上传摘要全部与 `SHA256SUMS` 一致，两份离线镜像另行完整下载复算通过。发布页包含双架构 SBOM、Agent、GOST Runtime、FXP、源码及原始测试记录。安装脚本 `check` 拉取并校验了该版本源码，返回同一镜像引用。[候选 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.332-ops-rc.1a7530e1) · [全部工件校验](https://github.com/mingeven/Forwardmax/releases/download/v2.3.332-ops-rc.1a7530e1/SHA256SUMS) · [安装和恢复命令](OPERATIONS_332_DEPLOYMENT.md)

| 最终检查 | 结果与证据 |
|---|---|
| 候选 CI | 31 个任务中 21 个通过，0 个失败，10 个按分支或事件条件跳过。跳过项包括其他阶段的长测、整机访客流程和专项发布任务。[完整 CI](https://github.com/mingeven/Forwardmax/actions/runs/50593500835) |
| 2.3.332 专项 | 91 项通过，0 失败，0 跳过。与前述本地专项同一测试组，不重复计数。[TAP](https://github.com/mingeven/Forwardmax/releases/download/v2.3.332-ops-rc.1a7530e1/operations-332.tap) |
| 双架构与 Linux | Ubuntu 24.04 AMD64 和 ARM64 原生构建及 TCP 带宽验证通过。Ubuntu 20.04、22.04、24.04 和 Debian 11、12、13 共 12 组通过容器兼容检查。Ubuntu 22.04 AMD64 另通过 GitHub 托管机预检。[CI 矩阵](https://github.com/mingeven/Forwardmax/actions/runs/50593500835) |
| 数据库 | SQLite、MySQL、PostgreSQL 迁移检查通过。带真实 Agent 的备份恢复验证使用 SQLite。[数据库 CI](https://github.com/mingeven/Forwardmax/actions/runs/50593500835/job/156112350013) |
| 恢复与转发 | 从 2.3.331 转入独立的 2.3.332 SQLite 数据卷，原管理员可登录，Agent 2.2.232 保持原主机身份，通过 TLS 持续通信且 TCP 回显成功。[恢复及资源记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.332-ops-rc.1a7530e1/operations-footprint.jsonl) |
| 现有业务规则 | 面板和 Agent 的 GOST、Realm 实际转发，已引用资源切换保护、独立规则维护、原 GOST 长连接及累计流量检查通过。其他引擎以 2.3.331 的验收为基线。[规则维护原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.332-ops-rc.1a7530e1/port-engines-panel.jsonl) · [六引擎历史验收](PORT_FORWARD_ENGINES.md) |
| HTTPS Proxy | 最终源码在隔离环境通过面板、Agent、Chromium 生命周期及实际代理请求检查。[HTTPS CI](https://github.com/mingeven/Forwardmax/actions/runs/50593500835/job/156114500427) |

### 轻负载对照

GitHub Actions 在同一 AMD64 运行机上先后运行两版主控，共用同版本 Agent 和 Caddy。逐容器核实 cgroup v2 的 2 核、1 GiB、Swap 0，分别采样约 30 秒。RSS 为采样结束时容器内进程 RSS 之和。CPU 占单核比例按采样窗口累计用量计算。网络速率按 Agent 容器的收发字节计算，包含代理、TLS 与控制通信开销。数据库和数据目录按文件实际字节相加。镜像大小采用 Docker inspect 值。[原始数据](https://github.com/mingeven/Forwardmax/releases/download/v2.3.332-ops-rc.1a7530e1/operations-footprint.jsonl)

| 指标 | 2.3.331 | 2.3.332 |
|---|---:|---:|
| Panel RSS / CPU | 155.06 MiB / 1.64% | 138.81 MiB / 0.91% |
| Agent 容器 RSS / CPU | 61.25 MiB / 0.48% | 61.32 MiB / 0.49% |
| Caddy RSS / CPU | 45.25 MiB / 0.18% | 45.68 MiB / 0.15% |
| AMD64 本地镜像大小 | 918.57 MiB | 918.90 MiB |
| SQLite 主文件 / 数据目录 | 1.98 / 2.66 MiB | 1.98 / 3.01 MiB |
| Caddy HTTPS 请求 / 其中成功的 Agent 同步 | 35 / 34 | 36 / 35 |
| Agent 容器收发速率 | 43.19 Kbps | 43.24 Kbps |

两版短窗口总 RSS 减少约 15.74 MiB，镜像增加约 0.33 MiB。轻负载采样用于此次相对比较。Agent 容器 RSS 包含其托管的运行时，不能作为 Agent 进程单独内存或长时间增长趋势的依据。

### 兼容性、风险及后续现场验收

- 本轮复用既有定位、客户端入口、DDNS、额度计数、隧道及部署机制。新增备用定位、额度和批量固定出口维护，扩展 SQLite 备份交接。没有增加常驻服务。新增数据库字段采用迁移，回滚使用升级前的备份。批量出口替换会改变所选线路，可能需要重连。
- Agent 2.2.232、GOST Runtime 3.2.6-forwardx.2、FXP 2.2.125 与 2.3.331 相同。已有 2.2.232 节点不需要升级。额度需要 2.2.231 起的网卡样本。受管 nftables 和 iptables 的新规则需要 2.2.232。
- 清理处理本工具识别的逾期临时文件，历史备份与回滚镜像手动管理。REALITY、Hysteria2 的创建和执行已在 2.3.329 撤下，本轮沿用基础版本的历史数据保护。
- 真实 IEPL、PO0、生产直播、实际供应商账单与 API／DDNS 服务账号、真实 X-UI 或 Xray 同机公网上线、实际 ACME 和公网 DNS 切换、两台独立服务器迁移均尚未验收。PO0 的每条规则独立 SNAT 源地址仍未实现。现场场景按此清单独立验收。
- 早先偶发 GOST 连接提前关闭及累计流量延迟尚未定位根因，候选源码复测通过。保留原始失败记录，无运行时改动。
