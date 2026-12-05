import { z } from "zod";

const ipv4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const clientEntryIPv4 = (value: string) => ipv4.test(value) && value.split(".").every(octet => Number(octet) <= 255);
export const clientEntryAddressesSchema = z.object({
  enabled: z.boolean(),
  entries: z.array(z.object({
    label: z.string().trim().min(1).max(64),
    address: z.string().trim().toLowerCase().transform(value => value.replace(/\.$/, ""))
      .refine(value => value.length <= 253 && (clientEntryIPv4(value) || domain.test(value)), "请输入 IPv4 地址或域名"),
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
