# HTTPS 代理接入 v2rayN

在运行中的资源打开「HTTPS 代理 → 查看与复制」，点击「复制 v2rayN 专用链接」。回到 v2rayN 主窗口按 Ctrl+V，确认节点名称和端口，选中该节点并按 Enter 设为活动服务器。节点使用 HTTP 出站加 TLS，连接代理时会校验服务端证书。剪贴板链接包含账号和密码，请勿转发。变更凭据后重新复制和导入，并选用新导入的节点。

较旧的客户端可以使用「复制标准 HTTPS 链接」，或在支持 HTTPS 正向代理的客户端手工填写。手工配置 v2rayN 时选择 HTTP 服务器与 Xray 内核，传输选 raw 或 TCP，安全类型选 TLS，SNI 使用代理域名，ALPN 填 `http/1.1`，保留证书校验。

本补丁通过现有所有者凭据接口取得当时有效的账号密码，在浏览器生成链接。现有 HTTPS 节点可以继续使用，升级范围为主控面板。

## 格式依据

选用 v2rayN 稳定版 7.25.6，源码提交 `1883178b5f1e222b6c6db2782e7a3d989b7cc18f`。`InnerFmt` 使用 UTF-8 JSON 和无填充 Base64URL。HTTP 是 `ConfigType=10`，Xray 是 `CoreType=2`，`ConfigVersion=4`。用户名、密码、端口、名称和 TLS 参数来自 `ProfileItem` 的同名字段。`ProtocolExtraItem` 与 `TransportExtraItem` 的分享对象用于额外协议和传输设置。这个 HTTP 代理使用标准 raw 传输，字段均由 `ProfileItem` 表达。 [7.25.6 源码](https://github.com/2dust/v2rayN/tree/1883178b5f1e222b6c6db2782e7a3d989b7cc18f)

已核对源码中的剪贴板路径。桌面主窗口将 Ctrl+V 交给 `MainWindowViewModel.AddServerViaClipboardAsync`，`ConfigHandler` 通过 `InnerFmt.Resolve` 解析并保存 HTTP 节点。随后 `V2rayOutboundService` 生成 Xray HTTP 出站配置，写入 TLS、SNI 和 ALPN。 [导入器](https://github.com/2dust/v2rayN/blob/1883178b5f1e222b6c6db2782e7a3d989b7cc18f/v2rayN/ServiceLib/Handler/Fmt/InnerFmt.cs) · [Xray 出站](https://github.com/2dust/v2rayN/blob/1883178b5f1e222b6c6db2782e7a3d989b7cc18f/v2rayN/ServiceLib/Services/CoreConfig/V2ray/V2rayOutboundService.cs)
