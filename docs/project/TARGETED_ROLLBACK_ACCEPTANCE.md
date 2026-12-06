# v2.3.329 定向回滚验收报告

| 发布信息 | 值 |
| --- | --- |
| 源码提交 | `f643cd0c09b8d64c420257ad4733b82df45afcf5` |
| 候选标签 | `v2.3.329-stability-rc.f643cd0c` |
| 主控镜像 | `ghcr.io/mingeven/forwardmax@sha256:58dcbdef6b34cc98cfff3ace02b6774ecec30376aaa114998000a11e63d36916` |
| Agent / FXP | 2.2.230 / 2.2.125 |
| SHA256SUMS 的 SHA-256 | `1f3c2bf8be8c0070ace7d263a31e288c5ee97b1fb07a8257578245404a9254e7` |

仓库发布页面包含两套 Linux 平台 Agent、FXP、GOST Runtime 和离线镜像，每套镜像带 SPDX 清单。已独立比对 GitHub 工件摘要、`SHA256SUMS`、镜像索引平台和源码标签。 [候选发布](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.329-stability-rc.f643cd0c) · [CI 记录](https://github.com/mingeven/Forwardmax/actions/runs/47619909920)

| 矩阵 | 实际证据 |
| --- | --- |
| A 原有接入与转发 | 本地验证原 SS、VMess 凭据经 GOST 可收发，错误凭据被拒绝。CI 验证原生 TCP、UDP、普通 GOST 默认值、旧 Realm/iptables 配置、编辑单条规则及保持无关长连接。 |
| B IEPL | 两个平台的原生 GOST 使用三个 IPv4 别名共用一个监听端口。Chromium 验证手工及非本机入口、智能域名、复制与资源内规则。旧数据库迁移保留多入口配置和 IPv4 监听标志。 |
| C 隧道 | 本地真实 GOST TLS/WSS 单独回归。原生 FXP 套件验证 TCP/UDP、V1/V2/V3 流量、反向连接、多出口分配、失效与恢复。原生运行时验证出口选路，隔离面板另记录实际 FXP 链路及规则 Mbps。 |
| D HTTPS 代理 | 隔离 IPv4 TLS 环境验证持续代理请求、证书信任、凭据、平台 DNS 归属、SMTP、历史流量、v2rayN 7.25.6 导入及凭据修改后的连接。v2.3.328 升级和旧 HY2 退役期间继续使用原 HTTPS 代理及 GOST 连接。 |
| E Agent | 验证旧版接入、认证、防重放、主控中断期间的独立连接、已有身份升级、无 GitHub 直连安装及持久化管理代理。双架构验证只读 IPv4 网络诊断。 |
| F 数据迁移 | 实际演练从 v2.3.323 和 v2.3.328 升级。旧 v2.3.328 Agent 离线时保留清理状态，重连后确认并释放 HY2 UDP 监听。平台旧 HY2 A 记录经独立标识清理。SQLite、MySQL、PostgreSQL 迁移保留旧协议数据、IEPL 配置和 HTTPS 凭据、域名授权及流量。另验证备份恢复和升级失败回退。 |
| G 界面和发布 | 浏览器验证主机及诊断、多入口、四个监控页、主机详情、列表和资源内编辑。双架构原生构建、工件校验及镜像标签比对通过。 |

[主机监控截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.329-stability-rc.f643cd0c/monitoring-host-detail.png) · [多入口截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.329-stability-rc.f643cd0c/multi-ingress-host.png) · [IPv4 拓扑诊断截图](https://github.com/mingeven/Forwardmax/releases/download/v2.3.329-stability-rc.f643cd0c/host-network-diagnostics.png) · [HTTPS 与旧 Agent 原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.329-stability-rc.f643cd0c/https-proxy-acceptance.jsonl) · [原生转发与节点升级记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.329-stability-rc.f643cd0c/native-operations.jsonl)

真实运营商 IEPL 的入口映射、回程和现场 PassWall 仍待授权验收。v2.3.324 至 v2.3.327 的旧结构兼容根据增量迁移测试确认，真实旧运行时验收使用 v2.3.328 的 HY2。已有旧 REALITY 规则走同一认证撤销流程，并有保留端口、版本核对和归档用例；本轮没有逐版本启动旧 REALITY 进程。所有部署、故障和流量操作都在隔离测试中完成。

[旧规则退役](TARGETED_ROLLBACK.md) · [升级、备份和回滚命令](TARGETED_ROLLBACK_DEPLOYMENT.md)
