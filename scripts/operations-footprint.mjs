// GitHub-hosted AMD64 runner only. Keep one isolated volume across the actual 331 -> 332 upgrade.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { retry } from "./phase031-workload.mjs";

const [image, sha, evidence] = process.argv.slice(2);
assert.ok(process.env.RUNNER_ENVIRONMENT === "github-hosted" && process.env.GITHUB_SHA === sha && image && evidence);
const baseline = "ghcr.io/mingeven/forwardmax@sha256:68fa36b2c3f17ff8b281d708b2f8cc75c4e94f5bbb1d43f509d09e10960b957f";
const proxy = readFileSync("deploy/lab-panel.compose.yml", "utf8").match(/image: (docker.io\/library\/caddy@sha256:[a-f0-9]{64})/)[1];
const tmp = mkdtempSync(join(tmpdir(), "ops332-"));
const id = "ops" + randomBytes(6).toString("hex");
const vol = id + "-data";
const password = randomBytes(24).toString("hex");
const username = "ops@fixture.invalid";
const containers = [];
const file = name => join(tmp, name);
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 }).trim();
const docker = (...args) => run("docker", ...args);
const inspect = (name, template) => docker("inspect", "--format", template, name);
const networkIP = name => inspect(name, "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}");
function launch(role, ...args) {
  const c = docker("run", "-d", "--network", id, "--network-alias", role,
    "--cpus", "2", "--memory", "1g", "--memory-swap", "1g",
    "-e","HTTP_PROXY=", "-e","HTTPS_PROXY=", "-e","http_proxy=", "-e","https_proxy=", "-e","NO_PROXY=*",
    ...args);
  containers.push(c);
  return c;
}
function close() {
  while (containers.length) docker("rm", "-fv", containers.pop());
}
function sample(c) {
  const pid = inspect(c, "{{.State.Pid}}");
  const group = readFileSync("/proc/" + pid + "/cgroup", "utf8").trim().split("0::")[1];
  const cpu = Number(readFileSync("/sys/fs/cgroup" + group + "/cpu.stat", "utf8").match(/usage_usec (\d+)/)[1]);
  const rss = docker("top", c, "-eo", "rss").split("\n").slice(1).reduce((sum, line) => sum + Number(line), 0);
  const dev = run("sudo", "-n", "cat", "/proc/" + pid + "/net/dev").split("\n").find(line => line.includes("eth0:")).trim().split(/\s+/);
  return { rssKiB: rss, cpu, bytes: Number(dev[1]) + Number(dev[9]), t: performance.now() };
}
function compare(start, end) {
  const sec = (end.t - start.t) / 1000;
  return { seconds: sec, cpuPctOneCore: (end.cpu - start.cpu) / (10000 * sec),
    rxTxBytes: end.bytes - start.bytes, rssKiB: end.rssKiB, initialRssKiB: start.rssKiB };
}
async function measure(ref, previous) {
  const identity = JSON.parse(docker("image","inspect",ref))[0];
  const revision = identity.Config.Labels["org.opencontainers.image.revision"];
  assert.equal(revision, previous ? "23cc533979b34e03520d973e27650e8aa6a51acd" : sha);
  const panel = launch("panel", "-v", vol + ":/data", "-e", "DATABASE_TYPE=sqlite", ref);
  const origin = "http://" + networkIP(panel) + ":3000";
  let cookie;
  async function rpc(route, data) {
    const response = await fetch(origin + "/api/trpc/" + route, { signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", ...(cookie && {cookie}) },
      ...(data && { method:"POST", body: JSON.stringify({json:data}) }) });
    assert.equal(response.status,200,route);
    cookie = response.headers.get("set-cookie")?.split(";",1)[0] ?? cookie;
    return (await response.json()).result.data.json;
  }
  const setup = await retry(() => rpc("setup.status"), 45, 500);
  assert.equal(setup.hasAdmin, !previous);
  if (!setup.databaseConfigured) await rpc("setup.saveDatabase", {type:"sqlite", sqlite:{path:"/data/forwardx.db"}});
  if (previous) await rpc("setup.createAdmin", {email:username, password, name:"Ops fixture"});
  await rpc("auth.login",{username,password});
  if (previous) {
    const {key} = await rpc("agentTokens.configureDiscovery",{enabled:true});
    const discover = await fetch(origin + "/api/agent/discover", {method:"POST",
      headers:{"content-type":"application/json", authorization:"Bearer " + key},
      body:JSON.stringify({registrationId:randomBytes(32).toString("hex"), hostname:"ops-fixture"})});
    assert.ok(discover.ok);
    const {token} = await discover.json();
    assert.match(token,/^[a-f0-9]{64}$/);
    writeFileSync(file("agent.json"),JSON.stringify({token,panelUrl:"https://ops.fixture.test"}),{mode:0o600});
    await rpc("agentTokens.configureDiscovery",{enabled:false});
  }
  // A private CA and internal Docker bridge exercise actual TLS without public ACME or public DNS.
  writeFileSync(file("Caddyfile"), `{
  default_bind 0.0.0.0
  servers {
    protocols h1 h2
  }
}
ops.fixture.test {
  tls internal
  log {
    output file /tmp/requests.log
    format json
  }
  reverse_proxy ${networkIP(panel)}:3000
}
`);
  const caddy = launch("ops.fixture.test", "-v", file("Caddyfile") + ":/etc/caddy/Caddyfile:ro", proxy);
  const address = networkIP(caddy);
  await retry(async () => {
    docker("cp", caddy + ":/data/caddy/pki/authorities/local/root.crt",file("ca.crt"));
    const health = run("curl","-q","--noproxy","*","-4fsS","--max-time","4","--cacert",file("ca.crt"),
      "--resolve","ops.fixture.test:443:"+address,"https://ops.fixture.test/api/database-health");
    assert.equal(JSON.parse(health).state,"healthy");
  }, 20, 500);
  const agent = launch("agent","--add-host","ops.fixture.test:"+address,
    "-v",file("ca.crt")+":/tmp/root.crt:ro","-v",file("agent.json")+":/tmp/agent.json:ro",
    "-e","SSL_CERT_FILE=/tmp/root.crt", "--entrypoint","/app/dist/agent/forwardx-agent-linux-amd64",
    baseline, "-config", "/tmp/agent.json");
  const query = sql => JSON.parse(docker("exec",panel,"node","-e",
    'console.log(JSON.stringify(require("better-sqlite3")("/data/forwardx.db",{readonly:true}).prepare(process.argv[1]).all()))',sql));
  await retry(async () => {
    const [host] = query("SELECT id,lastHeartbeat FROM hosts");
    assert.ok(host?.id && Number(host.lastHeartbeat) > 0 && inspect(agent,"{{.State.Running}}") === "true");
    assert.ok(Number(docker("exec", caddy,"wc","-l","/tmp/requests.log").split(/\s+/)[0]) >= 2);
  }, 35, 750);
  await sleep(7000);
  const requests = () => Number(docker("exec", caddy,"wc","-l","/tmp/requests.log").split(/\s+/)[0]);
  const count = requests();
  const start = [panel,agent,caddy].map(sample);
  await sleep(30000);
  const [panelCost, agentCost, caddyCost] = [panel,agent,caddy].map((c,i) => compare(start[i],sample(c)));
  const backgroundRequests = requests() - count;
  assert.ok(backgroundRequests > 0 && agentCost.rxTxBytes > 0, "expected control traffic via Caddy");
  const [host] = query("SELECT id,lastHeartbeat FROM hosts");
  assert.ok(host.id === 1 && host.lastHeartbeat >= Date.now()/1000 - 30);
  const sizes = JSON.parse(docker("exec",panel,"node","-e",`
    const fs=require("node:fs"),files=fs.readdirSync("/data",{recursive:true}).map(x=>"/data/"+x).map(f=>fs.statSync(f));
    console.log(JSON.stringify({dbBytes:fs.statSync("/data/forwardx.db").size,dataBytes:files.reduce((s,f)=>s+(f.isFile()?f.size:0),0)}))
  `));
  const record = { revision, version:identity.Config.Labels["org.opencontainers.image.version"],
    tls:true, originalAdmin:true, originalAgent:"2.2.232", imageBytes:identity.Size, ...sizes,
    backgroundRequests, panel:panelCost, agent:agentCost, caddy:caddyCost };
  appendFileSync(evidence,JSON.stringify(record)+"\n");
  console.log(record);
  close();
}
try {
  docker("pull",baseline);
  docker("pull",proxy);
  docker("network","create","--internal",id);
  docker("volume","create",vol);
  await measure(baseline,true);
  await measure(image,false);
} finally {
  close();
  docker("volume","rm",vol);
  docker("network","rm",id);
  rmSync(tmp,{recursive:true,force:true});
}
