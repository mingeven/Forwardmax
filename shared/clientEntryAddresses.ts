import { z } from "zod";

const ipv4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const clientEntryIPv4 = (value: string) => ipv4.test(value) && value.split(".").every(octet => Number(octet) <= 255);
// A display/copy override is never used for dialing, bind addresses or DNS.
export const clientEntryAddressSchema = z.string().trim().toLowerCase().transform(value => value.replace(/\.$/, ""))
  .refine(value => value.length <= 253 && (clientEntryIPv4(value) || domain.test(value)), "请输入 IPv4 地址或域名");
export const clientEntryAddressesSchema = z.object({
  enabled: z.boolean(),
  entries: z.array(z.object({
    label: z.string().trim().min(1).max(64),
    address: clientEntryAddressSchema,
    enabled: z.boolean(),
  })).max(16),
  defaultIndex: z.number().int().min(0).max(15).nullable(),
}).superRefine(({ enabled, entries, defaultIndex }, ctx) => {
  if (new Set(entries.map(entry => entry.address)).size !== entries.length) {
    ctx.addIssue({ code: "custom", message: "入口地址不能重复" });
  }
  if ((enabled || defaultIndex !== null) && (defaultIndex === null || !entries[defaultIndex]?.enabled)) {
    ctx.addIssue({ code: "custom", message: "请选择一个已启用的默认入口地址" });
  }
});
export type ClientEntryConfig = z.infer<typeof clientEntryAddressesSchema>;
export function readClientEntryConfig(value: unknown): ClientEntryConfig {
  try {
    return clientEntryAddressesSchema.parse(typeof value === "string" ? JSON.parse(value) : value);
  } catch {
    return { enabled: false, entries: [], defaultIndex: null };
  }
}
export function activeClientEntries(value: unknown) {
  const { enabled, entries, defaultIndex } = readClientEntryConfig(value);
  if (!enabled || defaultIndex === null) return [];
  return [entries[defaultIndex], ...entries.filter((entry, index) => entry.enabled && index !== defaultIndex)];
}

type DisplayEntryHost = {
  entryIp?: unknown;
  ddnsEnabled?: unknown;
  ddnsDomain?: unknown;
  ddnsIpVersion?: unknown;
  ddnsRecordType?: unknown;
  clientEntryAddresses?: unknown;
  ipv4?: unknown;
  ip?: unknown;
};

export function clientEntryChoices(host?: DisplayEntryHost | null, entryDomain?: unknown, inherited?: unknown) {
  const options: Array<{ value: string; label: string; clientAlias?: boolean }> = [];
  const push = (value: unknown, label: string, clientAlias = false) => {
    const result = clientEntryAddressSchema.safeParse(value);
    if (result.success && !options.some(row => row.value === result.data)) {
      options.push({ value: result.data, label, clientAlias });
    }
  };
  push(inherited, "资源指定");
  push(entryDomain, "共享域名");
  const aliases = activeClientEntries(host?.clientEntryAddresses);
  const manual = String(host?.entryIp || "").trim();
  if (!clientEntryIPv4(manual)) push(manual, "主机域名");
  if (host?.ddnsEnabled && host.ddnsIpVersion !== "ipv6" && host.ddnsRecordType !== "AAAA") push(host.ddnsDomain, "DDNS");
  // The configured default comes first within the same address family.
  for (const literal of [false, true]) {
    for (const entry of aliases) {
      if (clientEntryIPv4(entry.address) === literal) push(entry.address, entry.label, true);
    }
  }
  if (clientEntryIPv4(manual)) push(manual, "入口 IPv4");
  // Avoid exposing the management or transport address of a NAT / IEPL
  // host as a client endpoint when it has its own ingress configuration.
  if (!manual && !aliases.length) {
    if (clientEntryIPv4(String(host?.ipv4))) push(host?.ipv4, "IPv4");
    else push(host?.ip, "IPv4");
  }
  return options;
}
