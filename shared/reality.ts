export const REALITY_XRAY_VERSION = "26.11.9";
export const REALITY_MIN_AGENT = "2.2.226";
export const HYSTERIA_VERSION = "2.14.0";
export const HYSTERIA_MIN_AGENT = "2.2.227";
export const encryptedForwardProtocols = ["reality", "hysteria"] as const;
export type EncryptedForwardProtocol = typeof encryptedForwardProtocols[number];
export const encryptedForwardLabels = { reality: "VLESS + REALITY", hysteria: "Hysteria2" } as const;
export const REALITY_MAX_RULES = 16;

export function vlessRealityURL(input: {
  name: string; publicIp: string; port: number; serverName: string;
  uuid: string; publicKey: string; shortID: string;
}) {
  const query = new URLSearchParams({
    encryption: "none", security: "reality", type: "tcp", sni: input.serverName,
    fp: "chrome", pbk: input.publicKey, sid: input.shortID,
  });
  return `vless://${input.uuid}@${input.publicIp}:${input.port}?${query}#${encodeURIComponent(input.name)}`;
}
