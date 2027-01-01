// Only used by the disposable Phase IV lab. Do not expose payloads, credentials or command lines.
import fs from "node:fs";
import assert from "node:assert/strict";
const text = p => fs.readFileSync(p,"utf8").trim();
export function scope(pid) {
  const path = "/sys/fs/cgroup"+text("/proc/"+pid+"/cgroup").slice(3)+"/";
  const [quota,period]=text(path+"cpu.max").split(" ").map(Number);
  const cpu=Object.fromEntries(text(path+"cpu.stat").split("\n").map(s=>s.split(" ")));
  return [quota/period,+text(path+"memory.max"),+text(path+"memory.swap.max"),+cpu.usage_usec,+cpu.nr_throttled,+text(path+"memory.current")];
}
export function fixtures(processes) {
  const groups={source:scope("self")};
  assert.deepEqual(groups.source.slice(0,3),[1.5,805306368,0]);
  const queues={};
  for (const [name,rows] of Object.entries(processes)) {
    const role=name.split("-").at(-1),pid=rows[0].pid;
    if (/^(panel|echo)/.test(role)) {
      groups[role]=scope(pid);
      assert.deepEqual(groups[role].slice(0,3),[1,role==="panel"?536870912:268435456,0]);
      continue;
    }
    const sockets=[];
    for(const line of text("/proc/"+pid+"/net/udp").split("\n").slice(1)){
      const f=line.trim().split(/\s+/);
      const port=parseInt(f[1].split(":")[1],16);
      const [tx,rx]=f[4].split(":").map(x=>parseInt(x,16));
      if (rx || tx || +f.at(-1)) sockets.push([+f[9],port,parseInt(f[2].split(":")[1],16),tx,rx,+f.at(-1)]);
    }
    queues[role]=sockets;
  }
  return {groups,queues};
}
