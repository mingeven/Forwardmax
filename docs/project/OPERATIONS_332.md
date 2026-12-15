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
