# 软件依赖与来源审计

| 组件 | 固定来源 | 运行或构建用途 |
| --- | --- | --- |
| 面板和浏览器界面 | `package.json`、`pnpm-lock.yaml`、Node.js 22、pnpm 10.28.1 | React、tRPC、Express、Drizzle、SQLite 原生模块等。锁文件记录依赖版本及包完整性。 |
| Agent、FXP | `agent/go.mod`、`forwardx-fxp/go.mod` 及各自 `go.sum` | Go 1.24 原生代码，Linux AMD64/ARM64 静态工件。Go 模块路径保留上游命名以维持包引用。 |
| GOST | `go-gost/gost`，提交 `340ba32ef0bebc7293908007cc423dd5f33dd88c`，go-gost/x v0.8.1，ForwardX 补丁版本 `3.2.6-forwardx.2` | 原版经审查运行时镜像托管。固定二进制、构建记录、MIT 许可证以及源码归档。 |
| 容器及 HTTPS | `Dockerfile` 固定 Go、Node、Docker CLI 多架构摘要，部署 Compose 固定 Caddy 摘要 | 容器构建、持久化 SQLite、独立或共享反向代理。构建阶段仍依赖签名 APT 源。 |
| 可选运行时 | Realm、Nginx、socat、iptables/nftables、Mimic、iperf3 | 手动按用途配置。Mimic 可能需要相符的内核头文件、DKMS 和模块权限。Realm/Mimic 的独立上游可选下载需继续做单项供应链验收。 |
| 离线地理数据库、图谱和其他素材 | `server/assets`、`client/public`、`THIRD_PARTY_NOTICES.md` | 首选本地资产。管理员可能配置外链、主题或第三方插件，见外联清单。 |

各架构镜像内扫描生成 SPDX JSON，并与二进制 `SHA256SUMS`、对应源码、镜像摘要及 CI 链接一同发布。构建器和第三方服务的可用性仍决定从零重建的能力。源码与锁文件、Go 模块、基础镜像、可信系统包可按组织要求分别缓存。正式发布前还需补齐离线全量重建和漏洞扫描基线。
