import { request } from "node:https";

const origin = "https://api.cloudflare.com";
export const cloudflareZoneUrl = (id: string) => `${origin}/client/v4/zones/${encodeURIComponent(id)}`;
export const cloudflareRecordsUrl = (id: string) => `${cloudflareZoneUrl(id)}/dns_records`;

export async function requestCloudflare(url: string, init: { headers: Record<string, string>; method?: string; body?: string }) {
  const endpoint = new URL(url);
  if (endpoint.origin !== origin || !endpoint.pathname.startsWith("/client/v4/zones")) throw new Error("Invalid Cloudflare endpoint");
  return new Promise<Response>((resolve, reject) => {
    const req = request(endpoint, { ...init, family: 4, signal: AbortSignal.timeout(8_000) }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2_000_000) res.destroy(new Error("Cloudflare response exceeds limit"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        const status = res.statusCode ?? 502;
        resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status }));
      });
    });
    req.on("error", reject);
    req.end(init.body);
  });
}
