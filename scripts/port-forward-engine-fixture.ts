import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildCountingChainCmds,
  buildIptablesForwardCleanupCmds,
  buildIptablesForwardCmds,
  buildNftCleanupCmds,
  buildNftForwardCmds,
} from "../server/agentActionCommands";
import { buildNginxStreamServerBlock } from "../server/agentHeartbeatRoute";

const output = process.argv[2];
if (!output) throw new Error("Supply an output directory");
mkdirSync(output, { recursive: true });
const targetIp = "10.231.72.2";
const targetPort = 8443;
for (const tool of ["nftables", "iptables"] as const) {
  for (const [id, sourcePort] of [[12, 18080], [120, 18081]]) {
    const rule = { id, sourcePort, targetIp, targetPort, protocol: "both", ipv4Only: true };
    const apply = tool === "nftables" ? buildNftForwardCmds(rule) : [
      ...buildIptablesForwardCmds(rule),
      ...buildCountingChainCmds(sourcePort, targetIp, targetPort, "both", tool),
    ];
    const remove = tool === "nftables" ? buildNftCleanupCmds(rule) : buildIptablesForwardCleanupCmds(rule);
    writeFileSync(join(output, `${tool}-${id}-apply.sh`), apply.join("\n") + "\n");
    writeFileSync(join(output, `${tool}-${id}-remove.sh`), remove.join("\n") + "\n");
  }
}

const protocols = ["tcp", "udp"] as const;
writeFileSync(join(output, "gost.json"), JSON.stringify({
  services: protocols.map(proto => ({
    name: `fixture-${proto}`,
    addr: "0.0.0.0:18080",
    handler: { type: proto },
    listener: { type: proto },
    forwarder: { nodes: [{ name: "echo", addr: `${targetIp}:${targetPort}` }] },
  })),
}));
writeFileSync(join(output, "realm.toml"), `[network]
use_udp = true
no_tcp = false
ipv6_only = false
[[endpoints]]
listen = "0.0.0.0:18080"
remote = "${targetIp}:${targetPort}"
`);
writeFileSync(join(output, "nginx.conf"), [
  "load_module /usr/lib/nginx/modules/ngx_stream_module.so;",
  `pid ${output}/nginx.pid;`,
  "daemon off;",
  "events { worker_connections 128; }",
  "stream {",
  ...protocols.map(proto => buildNginxStreamServerBlock({
    name: `fixture-${proto}`,
    listenPort: 18080,
    proto,
    upstream: `${targetIp}:${targetPort}`,
    ipv4Only: true,
  })),
  "}",
].join("\n"));
