# 单台入口的 VLESS + REALITY

适用范围为 Panel 2.3.324、Agent 2.2.226、Linux AMD64 和 ARM64。基线为 release/final-stabilization 的 213fc47d48d6ccaf231ac33e52a4cce8f69e1ab7。只需要一台受管入口。ForwardX 隧道用于服务器之间的传输，VLESS + REALITY 加密客户端到入口的一段。入口到落地沿用原有落地协议。

## 配置

1. 初始超级管理员通过 HTTPS 面板操作。只需将使用此能力的入口升级至 Agent 2.2.226 或更新兼容版本。选择一个获授权的 TLS 1.3 掩护站点，核对公网 IPv4、TCP 443、SNI 和证书。
2. 在「链路管理 → 端口转发 → 添加端口转发」选择 VLESS + REALITY。填名称、已上线主机、掩护 IPv4 和 SNI。限速按每条规则、每个方向独立执行，0 表示不限速。流量倍率固定为 1。建议使用自管且无开放代理功能的掩护站点。REALITY 的回落只连接固定掩护站点。
3. 在「转发规则 → 添加 VLESS 规则」选资源，填规则名称、未占用的入口 TCP 端口，以及一个获授权的公网 IPv4 落地和端口。同一入口最多 16 条规则。主机端口策略继续生效。启用了协议过滤的主机暂不允许启用 VLESS 规则。
4. 看到「正常运行」后点击「连接信息 → 复制 VLESS 链接」。链接包含 UUID。只在授权客户端保存。客户端将该 VLESS 节点作为现有 SS 或 VMess 的前置，落地地址填规则相同的数字 IPv4 和端口。落地账号和密码留在客户端。关闭该链路的 UDP，避免将落地改写为域名。
5. 从受控客户端验证应用收发。面板内部探测只验证入口本机的 REALITY、VLESS 认证和落地 TCP 建连。客户端导入、防火墙、公网连通性和落地应用认证须单独验证。

## 监控及维护

「实时监控 → 转发监控」展示每条规则的入向、出向、TCP 连接、今日、本月、历史峰值和最后采样时间。payload 在单一 TCP 边界计量，累积流量包含两个方向及落地协议开销。日月按北京时间计算。节点每约五秒保存快照，主控保留收到的累计快照。无新鲜数据时显示未上报。VLESS 规则当前没有历史趋势曲线、倍率或 UDP 指标。

修改目标、停止、删除或轮换凭据会断开对应规则。变更端口前先停止并等待 Agent 确认。修改名称保留现有连接和认证信息。主控失联时已启动规则继续运行。重启 Agent 进程后规则会恢复并保留凭据，客户端需重连。升级期间安排维护窗口。

入口绑定具体的本机 IPv4。公网 NAT 入口需要有一个能唯一确定的非回环 IPv4。多地址 NAT 环境出现「没有明确的本机 IPv4」时，检查主机登记地址和接口。组件下载、端口和证书问题可在规则状态中查看。用经授权的掩护地址执行下列检查。

```bash
openssl s_client -connect "${COVER_IPV4}:443" -servername "$COVER_SNI" \
  -tls1_3 -verify_hostname "$COVER_SNI" -verify_return_error </dev/null
sudo ss -4lntp
sudo systemctl status forwardx-agent.service --no-pager
sudo journalctl -u forwardx-agent.service --since '15 minutes ago' --no-pager
```

## 工件和回滚

Xray-core v26.11.9 源码提交 676eaf66f8f05d4d558ee7a74b4736623d3feeb9，MPL-2.0。节点仅从自己的 HTTPS 主控拉取工件，校验 SHA-256 并执行版本检测后安装至 Agent 的专属状态目录。 [Xray 对应源码和许可证](https://github.com/XTLS/Xray-core/tree/v26.11.9)

| 工件 | SHA-256 |
| --- | --- |
| Linux AMD64 Xray | e87bce586acdb9136aa5b1f1d9c8db9f1ea1d145b6d86368c7f6f662f9f6a66d |
| Linux ARM64 Xray | c2d1e66a130556d32089adcf38202fcb6f9027e41fb456cc2cda9a5fabdc093a |

主控升级前备份 SQLite、主控加密密钥和反代配置。使用已校验候选版本对应的源码工具，记下输出的备份 ID。旧版主控无法管理新规则，回滚前在当前面板停止 VLESS 规则并确认。节点备份应保留 Agent 版本、节点身份及专属状态，文件仅限 root 阅读。 [已验证工具的下载及备份方法](FINAL_HANDOVER.md#候选主控升级和备份工具)

```bash
sudo env FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" backup
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" --candidate upgrade "$FMX_TOOLS" "$FMX_SUMS"
sudo bash "$FMX_TOOLS/scripts/forwardmax-agent-delivery.sh" upgrade "$HTTPS_PANEL" 2.3.324 "$INSTALLER_SHA"
sudo bash "$FMX_TOOLS/scripts/forwardmax-delivery.sh" rollback "$BACKUP_ID"
```

FXP 无需随此功能升级。Agent 升级只在所需入口运行，主控升级、节点升级和回滚命令各自独立执行。

## 验收记录

- 本地原生 AMD64 Xray 实测固定 TCP 收发、其他端口及地址拒绝、回环和云元数据地址拒绝、IPv6 及域名请求拒绝、每规则计量及另一路 TCP 连接保持。
- 原生 AMD64 Xray 使用同一 VLESS + REALITY 入口实际转发 Shadowsocks AEAD 和 VMess，并收到 IPv4 落地 HTTP 响应。
- SQLite 快测覆盖凭据静态加密、规则所有者鉴权、Agent 主机归属、过期配置版本回报、端口互斥及 HTTPS 代理回归。
- 双架构构建、按需安装和浏览器截图以候选对应的 CI 工件为准。
- PassWall + Xray、PassWall + Sing-box、Windows/macOS v2rayN 和实际 CN2 GIA 路径需要现场核对。
