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
