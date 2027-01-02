# 交接

工程质量专项当前停在[第五阶段 B 人工审查](ENGINEERING_QUALITY_PHASE_05B.md)。结论 **NO-GO**。分支 `test/quality-phase-05b`，已保留 331 直升证据和未闭环的 76 帧缺口。后文为历史交接。

工程质量专项停在[第五阶段 A 人工审查](ENGINEERING_QUALITY_PHASE_05A.md)。分支 `fix/quality-phase-05a`，运行时修改 `b167a615` 仅涉及 FXP UDP 地址分配。复核 [Q13](QUALITY_05A_Q13.md)、[分组实传](QUALITY_05A_SPLIT.md) 与[失败及成功原始记录](evidence/quality-phase-05a/README.md)。未签署发布通过，保留混跑缺包、过载与观察器缺口，不自动进入后续阶段。

此前[第四阶段人工审查](ENGINEERING_QUALITY_PHASE_04.md)。[持续负载](QUALITY_04_WINDOWS.md)和[原始证据](evidence/quality-phase-04/README.md)已归档。分离资源后六个窗口收齐，FXP 同机资源争用时仍会缺包，生产升级起点未确认。保留[第三阶段失败记录](ENGINEERING_QUALITY_PHASE_03.md)与[直接升级初审](UPGRADE_REVIEW_PHASE_02.md)。未进入第五阶段。

第一阶段工作位于 `feature/phase-01-baseline`。上游基线 v2.3.305、提交 `fad87f16d2e3886a2d4aad7f8af7c9f7176cecad`。项目仍处于实验准备阶段。

- [开发记录](DEVELOPMENT_LOG.md)保存构建、真实测试及限制。
- [架构](ARCHITECTURE.md)、[源码审查](SOURCE_AUDIT.md)、[差异矩阵](FEATURE_MATRIX.md)列出保留和扩展路径。
- [部署](DEPLOYMENT.md)、[测试](TEST_PLAN.md)、[安全](SECURITY.md)说明回环 Compose、固定摘要和验收条件。
- 第二阶段在测试节点授权后开始。先审查当前变更与 CI，确认三台测试 VPS、IPv4、域名、架构、线路和测试业务端口。以后按主控部署与健康/登录、两台 Agent 注册、IPv4 TCP/UDP、持久化及重连、单规则更新、离线续转的顺序验证。记录版本、状态及流量路径后再扩展入口、出口与多跳。
- 端到端 IPv4 约束、长连接排空、质量与配额动态调度及独立规则压力测试仍是待办。普通 TCP 节点故障需要重新连接。原生 arm64 与源码镜像须通过 CI；生产迁移还需 72 小时测试及用户批准。

## 第二阶段进展

`feature/phase-02-lab` 已准备原生 amd64/arm64 构建工作流、独立主控安装、HTTPS 首次初始化来源限制、固定上游镜像和维护命令。自定义发布需用户明确选择并提供源提交 SHA。真实 VPS 验收等待主控及 B/C 节点授权和网络参数，当前可用证据为回环测试、镜像测试与部署配置。详见 [第二阶段验收记录](PHASE_02_ACCEPTANCE.md)。

## 自主化专项

`feature/forwardmax-autonomy` 继承第二阶段提交 `e502a84`。现有测试主控由用户确认已初始化。专项优先审查授权、发布和外部通信，真实 B/C 转发闭环暂缓。运行时迁到 Forwardmax Release 固定版本，Agent 从面板取可核对资产。接续前检查 GitHub 工作流及实际测试镜像摘要，升级使用原 SQLite 和管理员。

阅读 [授权审计](LICENSE_AUDIT.md)、[依赖审计](DEPENDENCY_AUDIT.md)、[外联清单](EXTERNAL_CONNECTIONS.md)、[自主发布](SELF_HOSTED_RELEASE.md)、[升级](AUTO_UPDATE.md) 与 [用户手册](USER_MANUAL.md)。

专项实际证据更新于 [自主化验收报告](AUTONOMY_ACCEPTANCE.md)。

## 第三阶段实时监控

分支为 `feature/phase-03-monitoring`。阶段记录含监控与容量模型，验收记录区分真实回环、合成缓存和待做的多节点测试。现有计费、转发和配额路径延用。[阶段记录](PHASE_03_MONITORING.md) · [监控验收](MONITORING_ACCEPTANCE.md) · [资源报告](RESOURCE_BENCHMARK.md)

云环境至测试 VPS 的 SSH 连接返回拒绝。HTTP 出站代理拒绝连接面板域名，公网源站健康未证实。本阶段未在测试 VPS 执行升级。升级用原有 SQLite 与管理员，脚本自动备份及检查 HTTPS。监控扩展使用 Agent v2.2.220，在面板升级和登录验证后逐台维护测试 Agent。[试验主控升级及回滚](DEPLOYMENT.md#当前测试主控升级)

## 第三阶段专项补强

`fix/phase-03-1-monitoring` 继承 `ba07ec7`。后台采样和异常落库已经独立于浏览器。Agent v2.2.221、FXP v2.2.124 提供新的原生计数。线上已有转发由维护窗口逐台处理，先做完整 SQLite 备份。[监控架构](MONITORING_ARCHITECTURE.md) · [验收与限制](MONITORING_ACCEPTANCE.md#第三阶段专项补强) · [升级与回滚](DEPLOYMENT.md#当前测试主控升级)

Phase 03.1 正式版 v2.3.314 对应源码 `c4a78c6`，作为 Phase 04 稳定基线。`fix/phase-03-1-monitoring` 保存源码与验收文档。两入口、两出口、120 条规则计量、真实 netem、2 核和 1 GiB 限额下的 24 路 60 分钟长跑，以及 AMD64、ARM64 原生构建通过。[正式 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.314) · [最终验收](MONITORING_ACCEPTANCE.md#phase-031-正式验收-v23314) · [资源](RESOURCE_BENCHMARK.md#v23314-正式资源数据) · [维护命令](DEPLOYMENT.md#phase-031-正式主控升级与回滚)

Phase 04 测试候选 v2.3.315 对应源码 `8a585b0`，开发分支为 `feature/phase-04-smart-balancing`，等待人工验收。候选通过同等资源的四节点长跑，24 条原 TCP 连接零中断。主控重启、Agent 离线及恢复、影子故障恢复与路由配置一致性均有实验记录。影子调度默认关闭，管理员可开启只读评估。[候选 Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.315) · [验收](SMART_BALANCING_ACCEPTANCE.md) · [升级与回滚](DEPLOYMENT.md#phase-04-候选测试与回滚)

当前专项分支为 `feature/exit-smart-balancing`。入口保持固定接入。FXP v1 隔离新连接分配、出口组注册、排空、规则计量及 60 分钟长跑已完成。24 小时低负载、监控通信独立计量与发布待验收。现有候选版本用于回退。[出口验收](EXIT_EXECUTION_ACCEPTANCE.md) · [专项资源](RESOURCE_BENCHMARK.md#出口专项资源目标)

`fix/exit-qualification` 完成策略持续启用的 60 分钟四节点复测、监控请求体单独计量和双架构检查。24 小时低负载仍需独立授权运行机。正式 Release 继续等待该门槛。[收尾验收](EXIT_EXECUTION_ACCEPTANCE.md#持续启用出口策略的-60-分钟验收) · [运行机条件和命令](EXIT_EXECUTION_ACCEPTANCE.md#测试方法)

`feature/phase-05-resilience` 从 `fix/exit-qualification` 的 `a181b8f` 建立。Phase 05 隔离开发和 CI 回归已独立启动。已验收的出口及监控基线冻结。当时拟定的 24 小时低负载门槛已由 Phase 06 快速验收替代。[Phase 05 出口容灾](EXIT_RESILIENCE.md)

Phase 05 四节点复测在实际 2 核、1 GiB、无 Swap 下通过。控制网接回后 695 ms 重新同步租约，存量连接持续收发。主动容灾的 60 分钟压力记录已归档，生产仍默认关闭，当时保留的 24 小时门槛已由 Phase 06 快速验收替代。[四节点复测](EXIT_RESILIENCE.md#四节点复测通过)

`fix/phase-05-1-stability` 继承 `5f7f5f9`。已完成三台独立 Ubuntu 虚拟机的整机重启、组合故障及 3,600.94 秒四节点复测，26 条压力窗口内的存量 TCP 中断为零。两入口 Agent 的长压测单核 CPU 为 5.08% 和 4.87%，3% 预算待在目标硬件复核。当时的 24 小时门槛由 Phase 06 快速验收正式替代。[Phase 05.1 验收](PHASE_05_1_STABILITY.md) · [最终资源记录](RESOURCE_BENCHMARK.md#最终-60-分钟资源复测)

Phase 06 交付分支基于 Phase 05.1 的 `597578f`，提供主控和出口节点的工件校验入口以及独立 L3 工具。候选发布要求 10 分钟压力和 15 分钟低负载，正式版本待人工审核。[交付清单及验收命令](PHASE_06_DELIVERY.md)

## HTTPS 代理平台化管理

候选版 v2.3.322-https-platform-rc.84884193 来自源码提交 84884193。支持 Cloudflare 平台公共域名、每代理累计流量和 IPv4 检测，以及独立的主机运维邮件。已完成双架构、隔离 Cloudflare/DNS、TLS SMTP 和 Chromium 验收。真实外部服务和国内线路仍待现场测试。 [Phase 02 验收、升级及回退](HTTPS_PROXY_PHASE02.md)

## 最终收尾

收尾候选 v2.3.323-final-rc.9db5a3c5 已发布，对应 9db5a3c5。最终文档汇总发布与镜像校验、短时转发及重启、主控和节点恢复命令及真实环境放行条件。 [最终交接](FINAL_HANDOVER.md)

### 单台入口 VLESS + REALITY

独立分支 feature/vless-reality-forwarding。资源入口、客户端加密范围、Xray 双架构工件和维护边界见 [VLESS + REALITY](https://github.com/mingeven/Forwardmax/blob/875352ec7ccb5774be011b972d97406bd7781110/docs/project/VLESS_REALITY.md)。

### Phase 04.2 单机加密转发

独立分支 feature/hysteria2-forwarding。VLESS 自动站点与 Hysteria2 的统一流程、证书归属及回滚见 [单机加密转发](https://github.com/mingeven/Forwardmax/blob/875352ec7ccb5774be011b972d97406bd7781110/docs/project/ENCRYPTED_FORWARDING.md)。

## v2.3.328 单机多入口与 IPv4 专线

在 `fix/encrypted-forwarding-experience` 继承 2.3.327。原有资源与规则使用同一后端就地管理，主机新增可选客户端连接地址，Agent 2.2.229 增加只读诊断与 REALITY 运行证据。FXP 和 GOST 工件继续复用。真实运营商接入、回程与 PassWall 留待授权环境验收。[配置说明](MULTI_INGRESS.md) · [验收记录](MULTI_INGRESS_ACCEPTANCE.md) · [候选升级](DEPLOYMENT.md#v23328-候选升级与回滚)

### v2.3.329 定向回滚

回滚范围、旧节点安全退役、数据保护及测试证据见 [定向回滚交付](TARGETED_ROLLBACK.md) 和 [差异审计](TARGETED_ROLLBACK_AUDIT.md)。

### v2.3.330 体验与带宽复核

已发布测试候选 `v2.3.330-stability-rc.cd289cff`。确认并修复规则同步期间反复启动强制 TCPing 的问题，保留 Agent 2.2.230 接入和原有 GOST、FXP 版本。实际运营商 IEPL 与 NY 同窗对照待现场验收。[体验改动和编号](STABILITY_UX_330.md) · [带宽专项](BANDWIDTH_ACCURACY_330.md) · [候选升级和回滚](STABILITY_UX_330_DEPLOYMENT.md)

### v2.3.331 六种端口转发工具候选

`v2.3.331-port-engines-rc.23cc5339` 已发布。保留已引用资源的引擎锁定，验证维护窗口内原端口复用、恢复及独立计量。真实 PO0 与 IEPL 留待现场验收。[验收和能力表](PORT_FORWARD_ENGINES.md) · [候选升级、备份及回滚](PORT_FORWARD_ENGINES_DEPLOYMENT.md)
