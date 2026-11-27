# 商业授权与许可证审计

审查基线为 ForwardX v2.3.305，提交 `fad87f16d2e3886a2d4aad7f8af7c9f7176cecad`。Forwardmax 保留仓库 AGPL-3.0、版权声明和对应源码。已修改的源码、第三方声明和发布构建来源随版本提供。GOST 上游 MIT 许可证随运行时发布。[LICENSE](https://github.com/mingeven/Forwardmax/blob/10c921ad88023727870218550797162c7c89fbad/LICENSE) · [第三方声明](https://github.com/mingeven/Forwardmax/blob/10c921ad88023727870218550797162c7c89fbad/THIRD_PARTY_NOTICES.md)

| 检查面 | 可复核证据 | 结果 |
| --- | --- | --- |
| 面板路由、数据库及认证 | `server/routers/auth.ts`、`server/_core/trpc.ts`、`drizzle/schema.ts`、`server/authorization.ts` | 登录、账号状态、授权和资源可见范围由部署者管理。所查路径未发现需要第三方激活成功才能使用面板的条件。 |
| 用户购买及额度 | `server/routers` 中的套餐、订单、主机和规则入口，`server/repositories` 中的订阅计费，`shared/planPurchase.ts` | 套餐期限、用户规则数和流量额度由本地计划、订单或运营者设置。保留相关功能及可选支付接口。 |
| Agent 身份 | `server/agentRoutes.ts`、`server/agentDiscovery.ts`、`server/agentCrypto.ts`、`agent/installation.go` | 安装认证、绑定和加密由自有主控提供。发现密钥可轮换，每台节点有独立安装身份。 |
| 转发引擎与规则 | `agent/main.go`、`forwardx-fxp`、`scripts/runtime-patches` | 所查配置和启动路径由面板规则及本机运行时驱动。未发现调用远程商业授权作为规则启动条件。 |
| 插件、支付及集成 | `server/repositories/pluginRepository.ts`、`plugins/`、`server/routers` 中的网关及通知配置 | 插件和第三方服务可按需启用。应独立复核插件及服务条款。 |
| 构建和部署 | `Dockerfile`、`scripts/build-agent-release.sh`、`scripts/fetch-runtime.sh`、原生 CI 与版本锁文件 | 核对来源、ELF 架构和 SHA-256。运行时为保留来源的镜像托管，暂未证明逐字节可重复构建。 |

源码检索覆盖了激活密钥、试用、到期停用、商业等级、机器绑定、授权接口、远程更新和节点配额相关入口。此前的上游资产下载与升级请求构成外部依赖，已从基础安装链路替换。现有验证覆盖源码调用链、已知工件和回归行为。尚未逐一反编译所有间接依赖、镜像组件和可选插件，也未对第三方商业条款提供法律结论。发布检查与隔离验收见 [自有发布](SELF_HOSTED_RELEASE.md)。
