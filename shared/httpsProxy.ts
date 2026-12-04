import { z } from "zod";

export const HTTPS_PROXY_MAX_PER_HOST = 8;
export const HTTPS_PROXY_MIN_AGENT = "2.2.224";

export const httpsProxyDomain = z.string().trim().max(254).transform(value => value.toLowerCase().replace(/\.$/, ""))
  .refine(value => value.length <= 253 && value.split(".").length >= 2 &&
    /[a-z]/.test(value.split(".").at(-1) ?? "") &&
    value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), "请输入完整域名，国际化域名请使用 Punycode");

export const httpsProxyHost = z.object({
  hostId: z.number().int().positive(),
  domain: httpsProxyDomain,
  port: z.number().int().min(1).max(65535).default(443),
});
export const httpsProxyName = z.string().trim().min(1).max(100);
export const proxyUsername = z.string().min(1).max(64).regex(/^[^:\x00-\x1f\x7f\uD800-\uDFFF]+$/u, "用户名不能包含冒号或控制字符");
export const proxyPassword = z.string().min(12, "密码至少需要 12 个字符").max(128).regex(/^[^\x00-\x1f\x7f\uD800-\uDFFF]+$/u, "密码不能包含控制字符");

export function httpsProxyURL(domain: string, port: number, username: string, password: string) {
  const encode = (part: string) => encodeURIComponent(part).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `https://${encode(username)}:${encode(password)}@${domain}:${port}`;
}

// v2rayN 7.25.6 InnerFmt and ProfileItem at 1883178b5f1e222b6c6db2782e7a3d989b7cc18f.
export function v2rayNHttpProxyURL(
  node: { name: string; domain: string; port: number },
  credentials: { username: string; password: string },
) {
  const profile = {
    ConfigVersion: 4,
    ConfigType: 10, // EConfigType.HTTP
    CoreType: 2, // ECoreType.Xray
    Remarks: node.name,
    Address: node.domain,
    Port: node.port,
    Username: credentials.username,
    Password: credentials.password,
    Network: "raw",
    StreamSecurity: "tls",
    Sni: node.domain,
    Alpn: "http/1.1",
    AllowInsecure: "false",
    MuxEnabled: false,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(profile));
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `v2rayn://http/${encoded}`;
}

export const proxyErrors: Record<string, string> = {
  cloudflare_token: "Cloudflare Token 无效、权限不足或无法解密。请核对密钥、Zone:Read 和 DNS:Edit 权限。",
  cloudflare_zone: "Cloudflare Zone 未激活，或公共域名不在该 Zone 内。",
  cloudflare_unreachable: "无法通过 IPv4 安全连接 Cloudflare API，请检查主控网络。",
  cloudflare_rejected: "Cloudflare 拒绝该操作。请核对 Zone、记录规则与 Token 权限。",
  cloudflare_conflict: "DNS 记录已存在、被修改或无法确认归属，未覆盖或删除。请核对 Cloudflare 记录后重试。",
  platform_domain_unauthorized: "该代理所有者已失去平台公共域名权限，尚未分配 DNS。",
  proxy_preflight_busy: "主机检测正在进行，将在稍后重试。",
  platform_domain_disabled: "平台公共域名已停用。请联系超级管理员。",
  dns_provision_failed: "公共域名部署尚未完成，请检查状态并安全重试。",
  listener_unavailable: "监听端口无法绑定。检查现有服务或节点低端口权限。",
  acme_ports_unavailable: "ACME 验证需要 TCP 80 或 443。请选择有可用验证端口的 VPS。",
  acme_failed: "证书申请或续期失败。检查域名 DNS、CAA 记录、验证端口和 VPS 到 CA 的 IPv4 连通性。",
  acme_retry_pending: "证书申请处于冷却期。检查 DNS 和端口后等待自动重试。",
  state_write_failed: "Agent 无法保存独立代理状态。检查节点磁盘和状态目录权限。",
  invalid_config: "Agent 拒绝配置或节点资源数量已达上限。",
  service_exited: "代理进程退出。Agent 会逐步重试启动。",
  probe_failed: "主控未能完成外部 TLS 和认证请求。检查公网监听端口、证书链和节点出站连通性，再点检测。",
  staging: "使用 ACME 测试环境。普通客户端不会信任测试证书。",
  dns_lookup: "DNS 检测未完成。检查权威 DNS 与本机 IPv4 DNS 解析器。",
  dns_a_missing: "域名没有 A 记录，请添加所示 IPv4 后重新检测。",
  dns_a_mismatch: "A 记录没有全部指向所选主机。请核对 IPv4，并将 CDN 代理改为仅 DNS 解析。",
  dns_aaaa: "域名仍有 AAAA 记录。请移除该代理域名的 AAAA 记录后重试。",
  proxy_port_reserved: "监听端口已经被面板资源占用，请改用其他端口。",
  agent_unavailable: "Agent 未响应。请检查节点在线状态、Agent 版本和 IPv4 HTTPS 管理链路。",
};
