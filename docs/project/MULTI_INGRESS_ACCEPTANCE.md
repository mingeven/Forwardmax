# v2.3.328 单机多入口验收

开发基线为 v2.3.327-encrypted-ux-rc.854bbe23。候选 Release 的 `forwardmax-release.json` 指向本次实际源码、镜像摘要及 CI，`SHA256SUMS` 覆盖发布工件、截图及原始证据。浏览器只使用隔离的配置样本，不播报模拟流量。

| 项目 | 证据与验收边界 |
| --- | --- |
| A 普通单 IP | SQLite 回归覆盖原有固定端口、默认监听标志和已有配置。原生 GOST 与 FXP 检查覆盖真实 TCP/UDP 及无关长连接保护。 |
| B 多入口 | 浏览器用三项 IPv4 与一个域名验证设置、默认排序、规则内显示和剪贴板。 |
| C 单机专线 | 原生 GOST 使用三个回环 IPv4 访问同一个端口和固定收发目标，内核表只有一个 IPv4 监听，没有对应 IPv6 监听。SQLite 检查只有一个运行子规则，逻辑流量统计不重复。该环境不包括运营商回程。 |
| D 双机隧道 | 原生 FXP 专项验证真实收发、规则隔离、出口候选切换和未受影响连接。原有隧道与出口组沿用旧实现。 |
| E REALITY | 固定版 Xray 通过兼容客户端认证、固定目标收发、错误认证拒绝、独立统计及同机其他规则连接保护。四站点的 TLS 1.3 IPv4 检查由版本 CI 独立执行。公网生产客户端接入单独确认。 |
| F 端口管理 | 主机范围、手工冲突、并发随机、保留已有端口及事务异常后释放预留。测试使用隔离 SQLite。 |
| G 网络诊断 | 原生 CI 使用隔离 Linux 网络命名空间检查 UP、DOWN、无 IPv4、地址前缀、路由、策略表与实际监听。面板检查旧 Agent 和数据归属、缺失状态。外部回显和服务商路由需在目标节点复核。 |
| H 数据升级 | 数据库字段新增默认值，原有密码、端口、规则流量和节点接入流程不受此次数据迁移改写。SQL 专项覆盖旧 Agent 与原有记录。 |
| I IPv4 | 原生测试检查新 GOST 监听、Xray 固定 IPv4 目标、诊断命令与隔离网络；主控诊断使用已有认证 HTTPS 心跳。旧双栈监听不会因为打开地址展示模式而改绑。 |
| J 实际三网及 PassWall | 待授权测试环境验证。回环、新建网络命名空间和原生兼容客户端结果不代表实际三网接入、运营商回程或 PassWall。 |

新版 Agent 2.2.229 用于新增诊断和运行证据，旧 Agent 继续使用已部署规则。REALITY 和 HY2 仍使用原来的具体 IPv4 监听，服务商映射需要落到该监听。GOST 单机新规则用运行时已经支持的 IPv4 监听配置，GOST 核心和 FXP 核心未替换。

[连通和配置说明](MULTI_INGRESS.md) · [升级与回滚](DEPLOYMENT.md#v23328-候选升级与回滚)

## 候选发布记录

候选标签 `v2.3.328-encrypted-ux-rc.875352ec` 对应源码 `875352ec7ccb5774be011b972d97406bd7781110`。Linux AMD64、ARM64 原生构建及协议回归均通过。AMD64 的 Chromium 回归及真实内核网络诊断通过。发布索引的两个镜像均带有对应源码和 2.3.328 版本标签。公开发布的 52 项下载摘要与清单一致，包含两架构 SPDX。
[GitHub Release](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.328-encrypted-ux-rc.875352ec) · [验收 CI](https://github.com/mingeven/Forwardmax/actions/runs/47514650172)

| 项目 | 已核对值 |
| --- | --- |
| 镜像索引 | `ghcr.io/mingeven/forwardmax@sha256:b6fb836726d88fa3c894e1c85ce9ad8f13191bd2b46f5d1d100aee190d541619` |
| SHA256SUMS | `21580425d1929001f3a55c57c1e91a7f2016bf83877b72ab29bb59d093b91fa2` |
| panel-release-upgrade.sh | `628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1` |

[多入口配置截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.328-encrypted-ux-rc.875352ec/multi-ingress-host.png) · [资源就地管理截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.328-encrypted-ux-rc.875352ec/scoped-port-rules.png) · [原生网络诊断记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.328-encrypted-ux-rc.875352ec/network-diagnostics.txt)
