# 外部网络通信与隐私

本表覆盖随主要运行路径分发的显式外联。管理员应根据实际启用的功能、配置与流量抓包复核放行范围。站点、代理、转发目的地和自定义插件可以产生额外通信。

| 组件与目标 | 启用或触发条件 | 传输数据 | 可用性与控制 |
| --- | --- | --- | --- |
| Agent → 自有主控域名 | 安装、注册、心跳、规则配置、带宽统计、升级 | 安装标识、配置、指标及鉴权数据 | 必需，直连使用 IPv4。显式代理的下一跳需按其配置独立核对。跨网使用 HTTPS。代理由运营者独立配置。 |
| 面板与浏览器 → `api.github.com` 的 `mingeven/Forwardmax` | 默认启用的版本检查，管理员查看版本或手动刷新 | 请求源 IP、GitHub 路径和常规 HTTP 元数据 | 可在系统设置关闭。离线时版本提示可用性受影响，核心服务继续本地运行。 |
| 发布及受控安装 → `github.com`、`release-assets.githubusercontent.com`、`ghcr.io` | 显式拉取或构建 | 公开版本、镜像摘要、软件包或仓库元数据 | 可从已校验的本地缓存或用户自有镜像部署。Agent 基础安装优先使用面板的本地资产。 |
| 校时 → 管理员提供的 HTTPS 源 | `FORWARDX_PANEL_TIME_SYNC` 显式启用并配置 `FORWARDX_PANEL_TIME_SOURCES` | HTTPS 时间探测，目的服务会看到请求来源 | 默认关闭，部署时维护宿主机时间。 |
| 地理补全 → `ipapi.co` | `FORWARDMAX_EXTERNAL_GEO=1` | 节点公开 IP | 默认关闭。保留本地地理库和缓存。Agent 不再调用 ipify、icanhazip 或 ident.me。NAT 节点可在面板配置管理地址。 |
| 开发者公告 → `raw.githubusercontent.com/mingeven/Forwardmax` | `FORWARDMAX_DEVELOPER_FEED=1` 且后台读取消息 | 公开公告文件请求 | 默认关闭。面板运营者可继续发布本地公告。 |
| DNS、DDNS、ACME | 解析配置域名、签发 HTTPS、启用 DDNS | 查询域名、验证请求、DDNS 凭据和更新 IP | 使用系统或代理配置。面板证书由现有 Caddy 管理，DNS 服务商由运营者配置。 |
| HTTPS 正向代理 → `acme-v02.api.letsencrypt.org` 或 `acme-staging-v02.api.letsencrypt.org` | 已创建并启用的代理申请证书或续期 | 代理域名、CSR、ACME 挑战数据和节点出口 IP | 按资源启用。仅 IPv4 HTTPS 请求及对应的入站 ACME 挑战。删除资源后停止。 |
| HTTPS 正向代理 → `api.ipify.org` | 部署后首次实际验证、手动点击检测 | 目标收到代理 IPv4 出站和普通 HTTPS 请求。代理认证信息只用于外层 TLS 内的代理握手 | 仅已启用的正式环境资源触发。使用真实认证 CONNECT 和目标证书校验。 |
| 通知、邮件、验证码、AI、支付 | 设置并启用相应集成 | 通知内容、收件人、验证码请求、选定 AI 上下文、订单与网关签名 | 可禁用，使用运营者选定服务。保留管理员配置的功能。 |
| 浏览器资源与插件 | 安装或启用主题、Live2D、外链图片、视频等 | 浏览器到相应 CDN 或模型服务的请求 | 插件和链接按配置产生通信。Live2D 涉及 jsDelivr/Cubism，默认基础安装无需启用。地区旗帜已改用本机渲染。 |
| 主动探测 | 显式启用流媒体解锁、云探针、URL 检测或测速 | 探测来源 IP、请求及目标名称 | 受功能配置控制。使用专用测试目标。 |
| 构建和可选系统依赖 | 容器构建、缺失必需系统包、手工安装可选组件 | 构建请求和软件包名称 | 签名系统源、npm、Go 模块或组件源。保留 TLS 和包签名验证。 |
| 隔离重启验收 → `cloud-images.ubuntu.com`、`keyserver.ubuntu.com` | CI 的 Phase 05.1 Ubuntu 虚拟机作业 | 官方系统镜像、签名清单和公开签名密钥的 IPv4 HTTPS 请求 | 仅测试 runner 下载。固定 Canonical 签名密钥指纹并校验镜像 SHA-256。业务运行和安装流程无需访问这两个地址。 |

转发目标地址由每条规则指定。主控可以向本平台注册的 Agent 下发配置或管理员批准的运维操作。应单独审计用户导入的插件、活动主题、第三方认证、自定义代理和 DNS 服务。当前没有对测试 VPS 注入网络限制。
