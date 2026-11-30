# 测试计划

在工作区检出根执行 `pnpm install --frozen-lockfile`、`pnpm exec tsc --noEmit`、`pnpm check:versions`、`pnpm test:server`、`pnpm build` 和 `pnpm docs:build`。采用 Node.js 22.23.5、pnpm 10.28.1 和 Go 1.24.13。用 `bash scripts/setup-baseline-go.sh` 安装校验过的 Go，将输出的 bin 目录加入 PATH；云端将 GOPATH 和 GOCACHE 指向工作区内可写缓存。用 `bash scripts/fetch-runtime.sh all` 下载并校验双架构运行时。将 amd64 二进制路径分别赋给 `FORWARDX_RUNTIME_TEST_BINARY` 和 `FORWARDX_TEST_GOST_BINARY`，前者运行 `node --import tsx --test server/runtimeFailoverIntegration.test.ts`，后者在 Agent 执行现有 Go 测试。各 Go 模块运行 `go test ./...`、`go vet ./...` 和 Linux amd64/arm64 的 `CGO_ENABLED=0 GOOS=linux GOARCH=<arch> go build .`。交叉编译及 ELF 检查后还需在目标架构执行。

隔离 VPS 测试采用主控、入口、出口各一台，外加测试客户端及接收端。在单入口/单出口后扩展多入单出、单入多出、多入多出和链式。每种拓扑执行 TCP、UDP、A/AAAA、仅 AAAA、IPv6 字面量拒绝和最终出口抓包。独立验证 PassWall/Xray/3x-ui。记录版本、拓扑、计数边界、抓包地址族、预期与实际。

长连接按 1、6、12、24 路、每路约 7 Mbps 分级加压。24 路约 168 Mbps，仅在有足够线路余量时执行。记录源与目的吞吐、重传、错误、延迟分位、断连以及规则/主机计量；在晚高峰重复。正式验收执行 72 小时真实线路连续稳定性试验，事先约定异常预算、停止条件及保留证据。

对主控、Agent、入口、出口、进程退出、延迟、丢包、带宽饱和、配额、下发失败、单规则变更和服务器重启分别注入单一变量。以测试连接持续测量检测、隔离、新连接恢复的时间，单独记录存量 TCP 是否断开。更换规则目标/删除/启停时持续观测无关规则连接。针对排空验证停止分配和存量结束两个时点。规则变更失败时比对磁盘、版本、进程及监听。仅授权独立环境做故障注入。

## 发版兼容性回归

每个版本构建 Linux amd64 和 arm64 的 Agent、FXP 与固定 GOST 工件，检查 SHA-256、静态 ELF、Go 架构和指令集元数据。优先跑 Ubuntu 20.04/22.04/24.04 的两架构组合，再覆盖 Debian 11/12/13。将容器发行版与实际 runner 宿主版本分别记录。

| 证据 | 必测内容 |
| --- | --- |
| 用户态容器矩阵 | 使用匹配架构的系统镜像，记录操作系统、架构、glibc 和二进制依赖。运行实际 IPv4 TCP/UDP 回环，验证发送内容和接收结果 |
| 原生宿主验收 | 执行主控预检与安装、HTTPS 登录、Agent 注册，验证 systemd 自启、异常恢复、宿主重启后规则恢复、IPv4 地址族、升级和快照回滚 |
| 混合版本 | 上一受支持版本 Agent 对候选主控、候选 Agent 对上一受支持版本主控。核对鉴权、心跳、增量下发、上线/断连恢复、旧字段缺省及指标口径 |
| 授权 VPS | 两架构优先覆盖 Ubuntu 22.04，再验 Ubuntu 20.04 节点。记录真实 TCP/UDP、直播长连、带宽采样与计数、IPv4 每跳抓包、服务和宿主重启、回滚 |

容器共享 runner 内核，测试报告单独记录二进制、内核和服务管理器证据。对未跑、跳过与失败分别标记。受影响的 Ubuntu 20.04/22.04 转发、兼容协议及回滚用例出现回归时暂停发布。


## 自主化发布回归

- `bash scripts/test-autonomous-panel.sh IMAGE` 使用无外网容器并核对面板登录、离线更新检查、Agent 资产及注册、心跳、规则创建和实际 IPv4 回环 TCP/UDP。该验证可在新的原生主控镜像上复用。
- `bash scripts/test-lab-maintenance.sh` 使用临时数据库和 Docker 桩核对备份成分、镜像归档、恢复原数据及拒绝损坏的摘要。
- `server/agentInstallScripts.test.ts` 包含篡改资产和升级失败恢复测试。实际主机启动、跨机线路传输与持续连接验收仍单独登记。

## 第三阶段监控回归

- `node --import tsx --test server/monitoringLive.test.ts server/monitoringSchema.test.ts server/managementPermissions.test.ts` 检查采样语义、容量、计数器重启、SQLite 迁移及管理员权限。使用 Node.js 22，与 SQLite 原生模块的 ABI 保持一致。
- `pnpm test:i18n` 检查所有静态客户端翻译键、占位符、语言选择及界面显示。
- 原生镜像工作流在隔离容器运行 `scripts/test-monitoring-live.mjs`，核对真实 Agent、GOST TCP 7→12 Mbps、持续连接、上行突增与活跃 TCP 连接数。独立压力基准使用 `pnpm exec tsx scripts/benchmark-monitoring.ts`。
- 真实多节点验收覆盖两入口、多出口、12/24 个并发业务、计量边界、监控开关和主控失联。依次记录接收端有效载荷、各跳速率、数据年龄、实际路径、CPU、RSS、数据库写入量及网络开销。将期望吞吐、实际吞吐、偏差和测量窗口同时写入 [验收记录](MONITORING_ACCEPTANCE.md)。

## 第三阶段专项补强回归

- 原生容器测试直接读取 `cpu.max` 和 `memory.max`，校验有效 2 核和 1 GiB。退出管理员登录后保持原连接，确认第二次突增入库。控制面故障测试仅在该隔离容器暂停指定的 Agent 和主控进程，分别验证停更、续转和新样本恢复。
- 使用 `node --import tsx scripts/benchmark-monitoring-runtimes.mjs /path/to/runtime` 测试本机两入口、两出口和 120 条实际链路。确认 12 路和 24 路的真实有效载荷、24 路同时升速时的预警、误差、进程 CPU、RSS 及断连数。
- 使用 `go test -run 'TestMonitoringTCP|TestGuardMonitoringReads' -v .` 核对 Agent 的 TCP_INFO。内核缺失 INET_DIAG 时记录跳过原因。FXP 的 `TestControlledFXPAddsRulesWithoutDisconnectingTCPOrUDPSessions` 验证原生计数与活动 TCP 下一跳。
- 结构化数据用 `node --import tsx --test --test-name-pattern='structured monitoring backup' server/seamlessMigration.test.ts` 验证 SQLite 导入导出。跨数据库流水线以两个独立服务运行 `server/monitoringDatabaseSwitch.integration.test.ts`，在隔离环境检查 SQLite 至 MySQL 和 PostgreSQL 的复制及目标实际数据。[跨库验收](https://github.com/mingeven/Forwardmax/actions/runs/46044865381)

## Phase 03.1 正式发布门禁

`release/phase-03-1-<面板版本>` 的原生 AMD64、ARM64 镜像与 Linux 兼容性通过后，由 `phase031` 在独立 Ubuntu 24.04 runner 装载同一 AMD64 镜像归档并验证 SHA-256。主控和四个 Agent 通过 IPv4 私有控制网络通信，转发测试独占 IPv4 业务网络。此验收仅适用于可创建 cgroup v2 实际限额、隔离 Docker 网络以及 netem 队列的专用测试机。

```bash
FORWARDMAX_PHASE031_DISPOSABLE=1 \
  node scripts/test-phase031-acceptance.mjs forwardmax:ci "$(git rev-parse HEAD)" /tmp/phase031-acceptance.jsonl
```

测试记录上传至 Actions。需核对 120 条规则独立双向计量、两入口两出口实际路径、正常突增和 netem 拥塞区分、物理链路故障恢复、控制面故障保护，以及实际资源限额下 24 条原连接 60 分钟完整留存。预检拒绝、缺失指标或中断的测试记录进入验收报告。允许为运行时原生不支持的指标标注缺失，例如 GOST 的独立 UDP 会话数。详情见 [验收记录](MONITORING_ACCEPTANCE.md) 和 [资源报告](RESOURCE_BENCHMARK.md)。

## Phase 04 候选发布门禁

使用 Node.js 22 运行 `node --import tsx --test server/smartBalancing/*.test.ts server/managementPermissions.test.ts`，核对采样语义、联合准入、共享容量、回放、连续样本和管理员权限。跨库工作流将现有监控和影子策略从 SQLite 复制到独立 MySQL、PostgreSQL 服务，验证目标库实际读取和决策持久化。

`release/phase-04-<面板版本>` 的原生镜像工作流沿用上节全部隔离门禁，并在同一原始连接长跑期间进行影子决策、Agent 断连及恢复、主控重启和调度配置错误演练。放行后才发布 `test` 预发行版本。以下命令只用于具备隔离 Docker 网络和 cgroup v2 的专用测试机，要求 `forwardmax:ci` 的 OCI 源码标签等于本次提交。

```bash
FORWARDMAX_PHASE031_DISPOSABLE=1 FORWARDMAX_PHASE04_SHADOW=1 \
  node scripts/test-phase031-acceptance.mjs forwardmax:ci "$(git rev-parse HEAD)" /tmp/phase04-acceptance.jsonl
```

核对租约之外的后台记录、故障时客户端原连接持续收发、实际路由指纹与全局资源范围。将影子模式关闭、共享容量不足、失效样本及跨库回归和真实数据面试验的证据分别记录。[Phase 04 验收](SMART_BALANCING_ACCEPTANCE.md)

## 出口专项验收

`feature/exit-smart-balancing` 在 AMD64 和 ARM64 原生构建后，以实际有效限额运行基线及隔离出口验收。新连接动作通过主控、Agent presence 和 FXP 私有套接字完成，使用出口实际套接字归属核对效果。采样单独统计 Agent、主控、转发进程及控制网。持续 24 小时的低负载运行使用独立主机并保留单调时钟、连接和资源记录。[边界与命令](EXIT_EXECUTION_ACCEPTANCE.md)

## Phase 05 出口容灾

基线固定为 `fix/exit-qualification` 的 `a181b8f`。单测检查原始租约和共享容量，对连续样本、延长隔离、自治到期、旧策略拒绝及显式关闭进行判定。真实 IPv4 回环验证目标 TCP 不可达、运行时故障、健康连接及全部出口不可用。四节点 CI 增加指定出口进程失效、健康出口接续、恢复和控制网络失联后的限额核对，继续执行原 120 规则、24 路、netem 和有效资源 60 分钟测试。分开记录故障注入、出口摘除、新连接成功、自治与同步的时间及测试边界。

Phase 05 当时约定独立 24 小时低负载。当前候选发布采用 [Phase 06 L3](PHASE_06_DELIVERY.md#三级快速验收)，核对 10 分钟压力、15 分钟低负载、原始记录和镜像校验。[Phase 05 验收](EXIT_RESILIENCE.md#验收)
