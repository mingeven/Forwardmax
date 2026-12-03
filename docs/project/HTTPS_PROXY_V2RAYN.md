# HTTPS 代理接入 v2rayN

在运行中的资源打开「HTTPS 代理 → 查看与复制」，点击「复制 v2rayN 专用链接」。回到 v2rayN 主窗口按 Ctrl+V，确认节点名称和端口，选中该节点并按 Enter 设为活动服务器。节点使用 HTTP 出站加 TLS，连接代理时会校验服务端证书。剪贴板链接包含账号和密码，请勿转发。变更凭据后重新复制和导入，并选用新导入的节点。

较旧的客户端可以使用「复制标准 HTTPS 链接」，或在支持 HTTPS 正向代理的客户端手工填写。手工配置 v2rayN 时选择 HTTP 服务器与 Xray 内核，传输选 raw 或 TCP，安全类型选 TLS，SNI 使用代理域名，ALPN 填 `http/1.1`，保留证书校验。

本补丁通过现有所有者凭据接口取得当时有效的账号密码，在浏览器生成链接。现有 HTTPS 节点可以继续使用，升级范围为主控面板。

## 格式依据

选用 v2rayN 稳定版 7.25.6，源码提交 `1883178b5f1e222b6c6db2782e7a3d989b7cc18f`。`InnerFmt` 使用 UTF-8 JSON 和无填充 Base64URL。HTTP 是 `ConfigType=10`，Xray 是 `CoreType=2`，`ConfigVersion=4`。用户名、密码、端口、名称和 TLS 参数来自 `ProfileItem` 的同名字段。`ProtocolExtraItem` 与 `TransportExtraItem` 的分享对象用于额外协议和传输设置。这个 HTTP 代理使用标准 raw 传输，字段均由 `ProfileItem` 表达。 [7.25.6 源码](https://github.com/2dust/v2rayN/tree/1883178b5f1e222b6c6db2782e7a3d989b7cc18f)

已核对源码中的剪贴板路径。桌面主窗口将 Ctrl+V 交给 `MainWindowViewModel.AddServerViaClipboardAsync`，`ConfigHandler` 通过 `InnerFmt.Resolve` 解析并保存 HTTP 节点。随后 `V2rayOutboundService` 生成 Xray HTTP 出站配置，写入 TLS、SNI 和 ALPN。 [导入器](https://github.com/2dust/v2rayN/blob/1883178b5f1e222b6c6db2782e7a3d989b7cc18f/v2rayN/ServiceLib/Handler/Fmt/InnerFmt.cs) · [Xray 出站](https://github.com/2dust/v2rayN/blob/1883178b5f1e222b6c6db2782e7a3d989b7cc18f/v2rayN/ServiceLib/Services/CoreConfig/V2ray/V2rayOutboundService.cs)

## 候选版验收

- 候选版本 `v2.3.321-v2rayn-rc.77310fb3`，源码 `77310fb31361bfc17dc4b4e98c3806d9dce342ad`。AMD64 和 ARM64 面板镜像已核对。 [候选发布](https://github.com/mingeven/Forwardmax/releases/tag/v2.3.321-v2rayn-rc.77310fb3) · [CI](https://github.com/mingeven/Forwardmax/actions/runs/47107476009) · [发布清单](https://github.com/mingeven/Forwardmax/releases/download/v2.3.321-v2rayn-rc.77310fb3/forwardmax-release.json)
- 官方 v2rayN 7.25.6 Linux AMD64 桌面包实际接收了剪贴板链接，数据库中的中文备注、域名、端口、带特殊字符的账号密码和 TLS 参数与生成值一致。通过客户端菜单反向导出，官方样本的相应字段与面板生成值一致。 [面板复制按钮](https://github.com/mingeven/Forwardmax/releases/download/v2.3.321-v2rayn-rc.77310fb3/https-proxy-share.png) · [桌面导入](https://github.com/mingeven/Forwardmax/releases/download/v2.3.321-v2rayn-rc.77310fb3/v2rayn-import.png)
- 导入 443 和 18443 均成功。实际请求在 18443 进行，使用客户端生成的 HTTPS 出站及发行包自带的 Xray 26.10.10。隔离 SOCKS 入口只承载本轮请求。Xray 拒绝了未知 CA，导入测试根后完成证书校验及真实 IPv4 出站。轮换后重新复制和导入，新凭据请求成功，旧凭据被拒绝。 [原始记录](https://github.com/mingeven/Forwardmax/releases/download/v2.3.321-v2rayn-rc.77310fb3/https-proxy-acceptance.jsonl)
- 桌面实测平台为 Linux AMD64。Windows、macOS 和其他 v2rayN 版本未进行桌面验收。

## 主控升级

以下命令适用于已初始化的 `/opt/forwardmax-lab` SQLite 主控。升级会短暂中断面板访问。保留脚本输出的备份 ID。已有 HTTPS 代理继续使用当前 Agent 2.2.224，无需重建节点。

```bash
(
  set -euo pipefail
  umask 077
  tag=v2.3.321-v2rayn-rc.77310fb3
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  curl -q -4fsSL --proto '=https' --proto-redir '=https' --retry 3 \
    "https://github.com/mingeven/Forwardmax/releases/download/$tag/panel-release-upgrade.sh" \
    -o panel-release-upgrade.sh
  printf '%s  panel-release-upgrade.sh\n' 628790bc501eeecd4785148af7006fe1507000836f38063702582fb4fe997ee1 | sha256sum -c -
  sudo bash panel-release-upgrade.sh "$tag" 52842fd4c072d483970e03ab7ab7e4f9f9aab00259e5f1b39a1c434d01bb3cc6
)
```
