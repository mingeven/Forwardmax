import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { retry } from "./phase031-workload.mjs";

const fixtureScripts = path.dirname(fileURLToPath(import.meta.url));
export const controlSubnet = "198.18.93.";
export const dataSubnet = "198.18.94.";
const monitoringEvidenceFile = "/tmp/phase031-monitoring-writes.json";

function run(command, args, input) {
  return new Promise((resolve, reject) => {
    const process = execFile(command, args, { maxBuffer: 4 * 1024 * 1024, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) {
        const output = (stderr.trim() || stdout.trim()).slice(0, 400);
        reject(new Error(command + " " + args[0] + " failed (" + error.code + "): " + output, { cause: error }));
      }
      else resolve(stdout.trim());
    });
    if (input !== undefined) {
      process.stdin.on("error", () => {});
      process.stdin.end(input);
    } else process.stdin.end();
  });
}

export const docker = (...args) => run("docker", args);
const root = (...args) => run("sudo", ["-n", ...args]);
const read = file => fs.readFileSync(file, "utf8").trim();

export async function startLab({ image, revision, evidence, nodeImage = image, entryArgs = [] }) {
  assert.equal(process.env.FORWARDMAX_PHASE031_DISPOSABLE, "1", "use a dedicated disposable Linux test runner");
  const engine = JSON.parse(await docker("info", "--format", "{{json .}}"));
  const rootless = (engine.SecurityOptions ?? []).some(option => option.includes("rootless"));
  evidence("environment", { cgroupDriver: engine.CgroupDriver, cgroupVersion: engine.CgroupVersion, rootless });
  assert.equal(engine.CgroupVersion, "2");
  assert.ok(["systemd", "cgroupfs"].includes(engine.CgroupDriver), "Docker must attach workloads to an effective cgroup");
  assert.ok(!rootless, "rootful Docker is needed for isolated netem");
  const [identity] = JSON.parse(await docker("image", "inspect", image));
  assert.equal(identity.Config.Labels["org.opencontainers.image.revision"], revision);
  assert.equal(identity.Os + "/" + identity.Architecture, "linux/amd64");
  evidence("image", { source: revision, imageId: identity.Id, version: identity.Config.Labels["org.opencontainers.image.version"] });
  const prefix = "fwxphase" + randomBytes(5).toString("hex");
  const slice = prefix + ".slice";
  const keeper = prefix + ".service";
  const networks = { control: prefix + "-control", data: prefix + "-data" };
  const names = [];
  const split = process.env.FORWARDMAX_QUALITY_SPLIT === "1";
  const createdNetworks = [];

  const cleanup = async () => {
    for (const name of names.reverse()) await docker("rm", "-fv", name).catch(error => evidence("cleanup-error", { command: "docker rm", error: error.message }));
    for (const network of createdNetworks.reverse()) await docker("network", "rm", network).catch(error => evidence("cleanup-error", { command: "docker network rm", error: error.message }));
    await root("systemctl", "stop", keeper, slice).catch(error => evidence("cleanup-error", { command: "systemctl stop", error: error.message }));
  };

  try {
    const lifetime = process.env.FORWARDMAX_EXIT_LOWLOAD_24H === "1" ? "27h" : "3h";
    await root("systemd-run", "--quiet", "--unit=" + keeper, "--slice=" + slice, "--property=RuntimeMaxSec=" + lifetime, "/usr/bin/sleep", "infinity");
    await root("systemctl", "set-property", "--runtime", slice, "CPUQuota=200%", "MemoryMax=1073741824", "MemorySwapMax=0");
    const group = await root("systemctl", "show", slice, "--property=ControlGroup", "--value");
    assert.equal(group, "/" + slice, "unexpected resource group location");
    const cgroup = "/sys/fs/cgroup" + group;
    const [quota, period] = read(cgroup + "/cpu.max").split(/\s+/).map(Number);
    const memory = Number(read(cgroup + "/memory.max"));
    assert.equal(quota / period, 2, "active CPU quota");
    assert.equal(memory, 1024 ** 3, "active memory cap");
    const swapMax = Number(read(cgroup + "/memory.swap.max"));
    assert.equal(swapMax, 0, "active swap cap");
    evidence("cgroup", { group, quota, period, memory, swapMax });
    const parent = engine.CgroupDriver === "systemd" ? slice : group;
    const clockTicks = Number(await run("getconf", ["CLK_TCK"]));
    assert.ok(Number.isInteger(clockTicks) && clockTicks > 0);

    for (const [kind, subnet] of [["control", controlSubnet], ["data", dataSubnet]]) {
      const network = networks[kind];
      await docker("network", "create", "--internal", "--subnet", subnet + "0/24", "--gateway", subnet + "1", network);
      createdNetworks.push(network);
      const [details] = JSON.parse(await docker("network", "inspect", network));
      assert.equal(details.Internal, true);
      assert.equal(details.EnableIPv6, false);
      assert.equal(details.IPAM.Config[0].Gateway, subnet + "1");
    }

    const runContainer = async (suffix, address, extraArgs, commands = [], containerImage = image) => {
      const name = prefix + "-" + suffix;
      await docker("run", "-d", "--name", name, "--label", "io.forwardmax.acceptance=" + prefix,
        ...(split && suffix==="panel" ? ["--cpus","1","--memory","512m","--memory-swap","512m"] : ["--cgroup-parent", parent]), "--network", networks.control, "--ip", address, ...extraArgs, containerImage, ...commands);
      names.push(name);
      return name;
    };
    const panelAddress = controlSubnet + "10";
    const exitExecution = process.env.FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE === "1"
      ? ["-e", "FORWARDMAX_ISOLATED_EXIT_EXECUTION=1"] : [];
    const resilience = process.env.FORWARDMAX_PHASE05_RESILIENCE === "1" ? ["-e", "FORWARDMAX_ISOLATED_EXIT_RESILIENCE=1"] : [];
    if (resilience.length) assert.ok(exitExecution.length, "isolated resilience requires the isolated exit fixture");
    const panel = await runContainer("panel", panelAddress, ["-e", "DATABASE_TYPE=sqlite", ...exitExecution, ...resilience]);
    const nodes = [];
    for (let index = 0; index < 4; index++) {
      const ctrl = controlSubnet + (21 + index);
      const ip = dataSubnet + (21 + index);
      const role = index < 2 ? "entry" : "exit";
      const name = await runContainer(role + (index % 2 + 1), ctrl,
        [...exitExecution, ...resilience, ...(process.env.FORWARDMAX_QUALITY_WINDOW ? ["-e", "FORWARDMAX_QUALITY_ECHO=1"] : []), ...(exitExecution.length ? ["-e", "FORWARDMAX_MONITORING_EVIDENCE_FILE=" + monitoringEvidenceFile] : []),
          ...(role === "entry" ? entryArgs : []),
          "--mount", "type=bind,src=" + fixtureScripts + ",dst=/fixture,readonly", "--entrypoint", "/bin/sh"],
        ["-c", "exec sleep infinity"], nodeImage);
      await docker("network", "connect", "--ip", ip, networks.data, name);
      nodes.push({ name, ctrl, ip, role, label: role + (index % 2 + 1) });
    }
    const pid = async name => {
      const info = JSON.parse(await docker("inspect", name))[0];
      assert.equal(info.Config.Labels["io.forwardmax.acceptance"], prefix);
      const pid = info.State.Pid;
      assert.ok(Number.isInteger(pid) && pid > 1);
      const parent = await root("cat", "/proc/" + pid + "/cgroup");
      const external = split && /-(panel|echo[12])$/.test(name);
      assert.equal(parent.startsWith("0::" + group + "/"), !external, "wrong fixture group");
      return pid;
    };
    const namespace = async (name, ...command) => root("nsenter", "--target", String(await pid(name)), "--net", "--", ...command);
    const iface = async (name, ip) => {
      const addresses = JSON.parse(await namespace(name, "ip", "-4", "-j", "addr"));
      const match = addresses.find(link => link.addr_info.some(row => row.local === ip));
      assert.ok(match, "fixture address not present: " + ip);
      return match.ifname;
    };
    const netNamespaces = new Set();
    for (const name of names) {
      const scope = await namespace(name, "ip", "-j", "-6", "addr", "show", "scope", "global");
      assert.equal(JSON.parse(scope).flatMap(link => link.addr_info).length, 0);
      const routes = JSON.parse(await namespace(name, "ip", "-j", "-6", "route", "show", "default"));
      assert.equal(routes.length, 0, "fixture has no IPv6 default route");
      const hostPID = await pid(name);
      const netns = await root("readlink", "/proc/" + hostPID + "/ns/net");
      assert.ok(!netNamespaces.has(netns), "containers must have independent network namespaces");
      netNamespaces.add(netns);
      evidence("namespace", { name, pid: hostPID, netns });
    }
    const [entry, exit] = [nodes.slice(0, 2), nodes.slice(2)];
    for (const node of exit) {
      if (split) {
        const name = prefix + "-echo" + node.label.slice(-1);
        await docker("run","-d","--name",name,"--label","io.forwardmax.acceptance="+prefix,
          "--network","container:"+node.name,"--cpus","1","--memory","256m","--memory-swap","256m",
          "--mount","type=bind,src="+fixtureScripts+",dst=/fixture,readonly",
          "-e","FORWARDMAX_QUALITY_ECHO=1","--entrypoint","node",image,"/fixture/phase031-exit-probe.mjs",node.ip);
        names.push(name);
      } else await docker("exec", "-d", node.name, "node", "/fixture/phase031-exit-probe.mjs", node.ip);
      await retry(async () => {
        const res = await fetch("http://" + node.ip + ":30999/evidence", { signal: AbortSignal.timeout(3000) });
        assert.ok(res.ok);
      }, 20);
    }

    return { panel, panelAddress, entry, exit, nodes, namespace, iface, cleanup, clientAddress: dataSubnet + "1",
      async startAgent(node, token) {
        await run("docker", ["exec", "-i", node.name, "sh", "-c", "umask 077; cat > /tmp/phase031-agent.json"], JSON.stringify({
          panelUrl: "http://" + panelAddress + ":3000", token,
        }));
        await docker("exec", node.name, "ln", "-sf", "/app/dist/agent/forwardx-runtime-linux-amd64", "/usr/local/bin/forwardx-runtime");
        await docker("exec", node.name, "ln", "-sf", "/app/dist/agent/forwardx-fxp-linux-amd64", "/usr/local/bin/forwardx-fxp");
        await docker("exec", "-d", node.name, "sh", "-c",
          "echo $$ >/tmp/phase031-agent.pid; exec /app/dist/agent/forwardx-agent-linux-amd64 -config /tmp/phase031-agent.json >/tmp/phase031-agent.log 2>&1");
      },
      async agentSignal(node, signal) {
        assert.ok(["STOP", "CONT"].includes(signal));
        const agentPid = Number(await docker("exec", node.name, "cat", "/tmp/phase031-agent.pid"));
        assert.ok(Number.isInteger(agentPid) && agentPid > 1);
        const name = await docker("exec", node.name, "readlink", "/proc/" + agentPid + "/exe");
        assert.match(name, /\/forwardx-agent-linux-amd64$/);
        await docker("exec", node.name, "sh", "-c", 'kill "-$1" "$2"', "phase031-agent-signal", signal, String(agentPid));
      },
      async reconnect(node, waitForDisconnect) {
        await docker("network", "disconnect", networks.control, node.name);
        try { await waitForDisconnect(); }
        finally { await docker("network", "connect", "--ip", node.ctrl, networks.control, node.name); }
      },
      async resources() {
        const control = {};
        const monitoring = {};
        for (const node of nodes) {
          const device = await iface(node.name, node.ctrl);
          const [link] = JSON.parse(await namespace(node.name, "ip", "-s", "-j", "link", "show", device));
          assert.ok(link.stats64);
          control[node.label] = { ifindex: link.ifindex, rx: link.stats64.rx.bytes, tx: link.stats64.tx.bytes };
          if (exitExecution.length) {
            const totals = JSON.parse(await docker("exec", node.name, "cat", monitoringEvidenceFile));
            assert.ok(totals.pid > 1 && totals.sampledAt >= Date.now() - 30_000, "stale Agent monitoring write totals");
            assert.ok(totals.monitorWrites > 0 && totals.presenceBodyBytes >= totals.monitorBodyBytes && totals.monitorBodyBytes > 0,
              "Agent must have sent real monitoring records");
            monitoring[node.label] = totals;
          }
        }
        const processes = {};
        for (const name of names) {
          const containerPID = await pid(name);
          const membership = await root("cat", "/proc/" + containerPID + "/cgroup");
          const pids = (await root("cat", "/sys/fs/cgroup" + membership.slice(3) + "/cgroup.procs")).split(/\s+/);
          processes[name] = (await Promise.all(pids.map(async processID => {
            assert.match(processID, /^[0-9]+$/);
            const status = await root("cat", "/proc/" + processID + "/status").catch(() => "");
            const rss = status.match(/^VmRSS:\s+(\d+) kB$/m)?.[1];
            if (rss === undefined) return null;
            const stat = await root("cat", "/proc/" + processID + "/stat").catch(() => "");
            const fields = stat ? stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/) : [];
            const cpuSeconds = (Number(fields[11]) + Number(fields[12])) / clockTicks;
            let openFDs = null;
            if (process.env.FORWARDMAX_QUALIFICATION_FDS === "1") {
              try { openFDs = fs.readdirSync("/proc/" + processID + "/fd").length; }
              catch { /* Process may have exited between the two reads. */ }
            }
            return { name: status.match(/^Name:\s+(\S+)$/m)?.[1], rssKiB: Number(rss), pid: Number(processID),
              startTick: Number(fields[19]) || null, cpuSeconds: Number.isFinite(cpuSeconds) ? cpuSeconds : null,
              ...(process.env.FORWARDMAX_QUALIFICATION_FDS === "1" ? { openFDs } : {}) };
          }))).filter(Boolean);
        }
        const sqlite = JSON.parse(await docker("exec", panel, "node", "-e",
          "const fs=require('node:fs'); console.log(JSON.stringify(Object.fromEntries(['','-wal','-shm'].map(s=>[s||'db', fs.statSync('/data/forwardx.db'+s,{throwIfNoEntry:false})?.size||0]))))"));
        return { cpu: read(cgroup + "/cpu.stat"), memory: Number(read(cgroup + "/memory.current")),
          memoryEvents: read(cgroup + "/memory.events"), peakMemory: fs.existsSync(cgroup + "/memory.peak") ? Number(read(cgroup + "/memory.peak")) : null,
          control, sqlite, processes, ...(exitExecution.length ? { monitoring } : {}) };
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
