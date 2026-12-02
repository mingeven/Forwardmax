# 国内入口与 Po0 接入

本手册适用于新开、独立授权的入口与出口。现有广州 Po0、配套香港出口及 NY 面板继续使用原有部署。Forwardmax 在隔离网络验证的项目和真实 Po0 待验项目分别见本页末尾。

## 准备主控和新节点

1. 在独立主控配置 IPv4 A 记录和可信 HTTPS，从允许的管理员 IPv4 登录。完成 SQLite 和管理员初始化后，从入口机确认 `/api/agent/discovery.sh` 可获取。管理员页面继续使用原有来源限制。更新后若仍返回 403，先检查是否访问了正确的 HTTPS 站点，以及该实例是否使用新版反代模板。
2. 在新节点确认获准的系统软件源可用。Debian/Ubuntu 可先用 `apt-cache policy curl jq ca-certificates` 检查来源。缺包时使用已配置的签名软件源和 IPv4 安装。对于完全断网的节点，把同发行版及版本的校验过的包通过批准路径送达。保留服务商原有源、默认网关、路由和防火墙。
3. 去「主机管理」临时开启自动发现，复制接入命令。在可达主控的维护机下载 `discovery.sh` 和 `install.sh`，使用经过审核的 HTTPS 地址并记录两者 SHA256。直连可用时可用面板命令，或者复制内置帮助「安装与部署」的双哈希接入命令。
4. 入口没有 GitHub 直连时，Agent、GOST Runtime 和 FXP 仍可从已初始化的主控获取。面板分发 AMD64 和 ARM64，面板版本路径下都有组件和校验值。正常安装不下载 Realm、Mimic 或 Nginx。已有旧规则使用的其他工具按规则实际需要保留或按需安装。升级使用新版本源码包中的 `scripts/forwardmax-agent-delivery.sh`，保留同目录的 `agent-proxy.sh`。没有变更二进制的节点可仅升级主控。
5. 主控也不可直达时，选择经批准且能访问主控 IPv4 的管理代理。将已校验的 discovery.sh 安全传给节点。在节点 root Bash 执行以下命令。接入令牌只交给负责该节点的人，完成后关闭普通自动发现。

```bash
(
  set -euo pipefail
  umask 077
  read -rp '已审核的 HTTPS 主控地址 ' PANEL_URL
  read -rp '审核过的当前面板版本号（不含 v） ' FORWARDX_AGENT_RELEASE_VERSION
  read -rp '本地 discovery.sh 的审核 SHA256 ' DISCOVERY_SHA
  read -rp '主控 install.sh 的审核 SHA256 ' FORWARDMAX_NODE_INSTALLER_SHA256
  read -rsp '管理代理地址（例如 http://IPv4:端口） ' FORWARDX_AGENT_PROXY
  printf '\n'
  read -rsp '面板自动发现密钥 ' NODE_KEY
  printf '\n'
  [[ "$PANEL_URL" == https://* && "$FORWARDX_AGENT_RELEASE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  [[ "$DISCOVERY_SHA" =~ ^[a-f0-9]{64}$ && "$FORWARDMAX_NODE_INSTALLER_SHA256" =~ ^[a-f0-9]{64}$ ]]
  printf '%s  discovery.sh\n' "$DISCOVERY_SHA" | sha256sum -c -
  export PANEL_URL FORWARDX_AGENT_RELEASE_VERSION FORWARDMAX_NODE_INSTALLER_SHA256 FORWARDX_AGENT_PROXY
  bash ./discovery.sh "$NODE_KEY"
  fwxm agent status
  fwxm agent proxy show
  fwxm agent tools status
)
```

代理只处理 Agent 下载、注册及管理通信。安装后保存在受限的本地 Agent 配置。代理应保证到主控的 IPv4 上游及 TLS 校验。修改或禁用管理代理使用 `sudo fwxm agent proxy set` 或 `sudo fwxm agent proxy off`。变更先在维护窗口核对重连和业务连接。按原来业务网卡测试隧道及出口拨号，业务数据和业务探测继续走本机路由。

## Po0 专线现场操作

购买前请与服务商核实广州入口和香港出口是否属同一互通网络、交付的 IPv4 和网卡、允许的监听及连接端口、必须使用的源地址、MTU/MSS、重启后网络配置及允许跑的隧道类型。服务商是否要求 NY 挂载，以及产品配额、网络限制和购买后操作按最新官方说明及工单核实。当前云开发环境无法访问官方站点，上述服务商条款未得到独立核实。请保留对应订单、文档版本和工单。[服务商 Wiki](https://wiki.uuuz.de/)

1. 只在新授权的广州和香港测试节点安装 Agent，分别检查上线和最新采样。核对香港侧允许收流量的私网 IPv4 和端口，确认两端没有经过主控代理转发业务。
2. 在「主机管理」配置香港出口的内网地址。到「链路管理 → 隧道」新建 ForwardX V1 正向隧道，选固定广州入口和固定香港出口，填香港侧获准的内网 IPv4 和监听端口。选择内网或明确录入连接地址。源码在没有明确连接地址且缺少内网地址时会回退到主机默认地址，所以现场应明确填写并核对。
3. 在「转发规则」新建只承载受控流量的 TCP 规则，选择该隧道。用入口 IPv4 和规则端口连测试目标，观察香港出口的私网监听和目标端看到的来源 IPv4。保留 PROXY 默认关闭。网络源 IPv4 由系统路由决定。
4. 在两端核对网卡、路由和 MTU。仅对管理员批准的测试连接查看 `ss` 或抓包，记录 TCP MSS。若系统所选源地址不符合服务商要求，先暂停开通并请服务商核对路由。当前 FXP V1 的 TCP 拨号使用 `tcp4`，没有在应用内显式绑定 `LocalAddr`。不修改默认网关和全局 MTU/MSS。
5. 测试节点批准重启后，核对 Agent 自动启动、原节点身份、隧道端口、入口实际源 IPv4 和规则监控。记录管理代理重连及新 TCP 收发，最后从目标端核对流量。

```bash
read -rp '香港出口获准的内网 IPv4 ' HK_IPV4
ip -4 address show
ip -4 route get "$HK_IPV4"
ip -o link show
sudo ss -4lntp
sudo ss -4tin
sudo systemctl is-enabled forwardx-agent.service
sudo fwxm agent status
```

源码依据是 [隧道连接地址选择](../../server/tunnelAddressSelection.ts) 和 [FXP TCP 拨号](../../forwardx-fxp/main.go)。本轮 GitHub Actions 仅覆盖隔离 IPv4 路由、系统选择源地址、FXP 连通及主控管理代理，测试状态见候选发布原始记录。真实广州至香港 Po0 的源地址限制、可用端口、MTU/MSS、产品限制及整机恢复须独立授权后验收。
