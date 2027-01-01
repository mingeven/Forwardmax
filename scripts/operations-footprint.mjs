// GitHub-hosted native runner only. Keep one isolated volume across the actual 331 -> 334 upgrade.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { retry } from "./phase031-workload.mjs";

const [image, sha, evidence] = process.argv.slice(2);
assert.ok(process.env.RUNNER_ENVIRONMENT === "github-hosted" && process.env.GITHUB_SHA === sha && image && evidence);
const baseline = "ghcr.io/mingeven/forwardmax@sha256:68fa36b2c3f17ff8b281d708b2f8cc75c4e94f5bbb1d43f509d09e10960b957f";
const proxy = readFileSync("deploy/lab-panel.compose.yml", "utf8").match(/image: (docker.io\/library\/caddy@sha256:[a-f0-9]{64})/)[1];
const tmp = mkdtempSync(join(tmpdir(), "ops334-"));
const id = "ops" + randomBytes(6).toString("hex");
const oldVol = id + "-old-data";
const newVol = id + "-new-data";
const password = randomBytes(24).toString("hex");
const username = "ops@fixture.invalid";
const containers = [];
const volumes = [];
let echo;
let expectedHostId;
let stage = "start";
const file = name => join(tmp, name);
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 }).trim();
const docker = (...args) => run("docker", ...args);
const safe = value => String(value ?? "").replaceAll("%","%25").replace(/[\r\n]+/g," ").slice(0,420);
const logFailure = error => {
  const stderr = error.stderr && Buffer.from(error.stderr).toString().trim();
  console.error("::error title=Operations staging::" + safe(stage + " · " + (stderr || error.message)));
  for (const c of containers) {
    try { console.error("Container state", inspect(c,"{{.Config.Image}} {{.State.Status}} {{.State.ExitCode}}")); }
    catch {}
  }
};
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
  const path = "/sys/fs/cgroup" + group;
  const [quota, period] = readFileSync(path + "/cpu.max","utf8").trim().split(/\s+/).map(Number);
  assert.equal(quota / period, 2);
  assert.equal(readFileSync(path + "/memory.max","utf8").trim(), "1073741824");
  assert.equal(readFileSync(path + "/memory.swap.max","utf8").trim(), "0");
  const rss = docker("top", c, "-eo", "pid,rss").split("\n").slice(1)
    .reduce((sum, line) => sum + Number(line.trim().split(/\s+/)[1]), 0);
  assert.ok(rss > 0,"could not sample process RSS");
  const devices = run("sudo", "-n", "cat", "/proc/" + pid + "/net/dev").split("\n");
  const dev = devices.find(line => /eth[0-9]+:/.test(line))?.trim().split(/\s+/);
  assert.ok(dev, "could not find the container interface");
  return { rssKiB: rss, cpu, bytes: Number(dev[1]) + Number(dev[9]), t: performance.now() };
}
function compare(start, end) {
  const sec = (end.t - start.t) / 1000;
  return { seconds: sec, cpuPctOneCore: (end.cpu - start.cpu) / (10000 * sec),
    rxTxBytes: end.bytes - start.bytes, rssKiB: end.rssKiB, initialRssKiB: start.rssKiB };
}
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const qa = process.env.FORWARDMAX_QUALITY_UPGRADE === "1";
let originalIdentity;
async function measure(ref, previous, mode = "original") {
  const revert = mode === "rollback";
  const upgraded = mode === "node";
  stage = (previous ? "331" : "334") + " inspect image and start panel";
  const identity = JSON.parse(docker("image","inspect",ref))[0];
  const revision = identity.Config.Labels["org.opencontainers.image.revision"];
  assert.equal(revision, previous || revert ? "23cc533979b34e03520d973e27650e8aa6a51acd" : process.env.QA_MIXED === "1" ? "cca5ee7ece43b668d15e82d44cc5749407c133af" : sha);
  const panel = launch("panel", "-v", (previous || revert ? oldVol : newVol) + ":/data", "-e", "DATABASE_TYPE=sqlite","-e","FORWARDX_TRUST_PROXY=1", ref);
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
  stage = (previous ? "331" : "334") + " check SQLite and original account";
  const setup = await retry(() => rpc("setup.status"), 45, 500);
  assert.equal(setup.hasAdmin, !previous);
  if (previous || !setup.databaseConfigured) await rpc("setup.saveDatabase", {type:"sqlite", sqlite:{path:"/data/forwardx.db"}});
  if (previous) await rpc("setup.createAdmin", {email:username, password, name:"Ops fixture"});
  await rpc("auth.login",{username,password});
  if (previous) {
    stage = "331 Agent registration";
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
  stage = (previous ? "331" : "334") + " create private Caddy TLS site";
  const caddyfile = file("Caddyfile");
  writeFileSync(caddyfile, `{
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
  stage = (previous ? "331" : "334") + " verify certificate and HTTPS health";
  await retry(async () => {
    docker("cp", caddy + ":/data/caddy/pki/authorities/local/root.crt",file("ca.crt"));
    const health = run("curl","-q","--noproxy","*","-4fsS","--max-time","4","--cacert",file("ca.crt"),
      "--resolve","ops.fixture.test:443:"+address,"https://ops.fixture.test/api/database-health");
    assert.equal(JSON.parse(health).state,"healthy");
  }, 20, 500);
  stage = (previous ? "331" : "334") + " Agent heartbeat";
  if (previous) {
    const sums = readFileSync("docs/project/evidence/quality-phase-05b/331.sha256","utf8");
    const oldPins = docker("exec",panel,"sh","-ec",`cd /app/dist/agent && sha256sum forwardx-agent-linux-${arch} forwardx-fxp-linux-${arch} forwardx-runtime-linux-${arch}`);
    for (const pin of oldPins.split("\n")) assert.ok(sums.split("\n").includes(pin));
  }
  const pins = upgraded ? docker("exec",panel,"sh","-ec",
    `cd /app/dist/agent && sha256sum forwardx-agent-linux-${arch} forwardx-fxp-linux-${arch} forwardx-runtime-linux-${arch}`) : "";
  if(upgraded) {
    assert.equal(pins.split("\n").length,3);
    writeFileSync(file("pins"),pins+"\n",{mode:0o600});
  }
  const agent = launch("agent","--add-host","ops.fixture.test:"+address,
    "-v",file("ca.crt")+":/tmp/root.crt:ro","-v",file("agent.json")+":/tmp/agent.json:ro",
    ...(qa ? ["-v",file("identity")+":/qa"] : []),
    ...(upgraded ? ["-v",file("pins")+":/pins:ro"] : []),
    "-e","SSL_CERT_FILE=/tmp/root.crt", "--entrypoint","/bin/sh",baseline,"-ec",
    qa ? `
      umask 077
      cp /tmp/agent.json /qa/agent.json
      bin=/app/dist/agent
      if [ -f /pins ]; then
        cd /qa
        bin=/qa
        while read -r sha name; do
          curl -q -4fsS --proto '=https' --cacert /tmp/root.crt --max-time 20 "https://ops.fixture.test/api/agent/assets/v2.3.334/$name" -o "$name"
        done </pins
        sha256sum -c /pins
        chmod 700 forwardx-*-linux-${arch}
      fi
      ln -sf "$bin/forwardx-runtime-linux-${arch}" /usr/local/bin/forwardx-runtime
      ln -sf "$bin/forwardx-fxp-linux-${arch}" /usr/local/bin/forwardx-fxp
      exec "$bin/forwardx-agent-linux-${arch}" -config /qa/agent.json
    ` : `ln -sf /app/dist/agent/forwardx-runtime-linux-${arch} /usr/local/bin/forwardx-runtime; exec /app/dist/agent/forwardx-agent-linux-${arch} -config /tmp/agent.json`);
  const query = sql => JSON.parse(docker("exec",panel,"node","-e",
    'console.log(JSON.stringify(require("better-sqlite3")("/data/forwardx.db",{readonly:true}).prepare(process.argv[1]).all()))',sql));
  const agentIP = networkIP(agent);
  const controlRequests = () => docker("exec", caddy, "cat", "/tmp/requests.log")
    .split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(event =>
      event.status === 200 && event.request?.remote_ip === agentIP && event.request.method === "POST" &&
      /^\/api\/sync(?:\?|$)/.test(event.request.uri)).length;
  const currentHost = await retry(async () => {
    const rows = query('SELECT id,"lastHeartbeat","agentVersion" FROM hosts WHERE "lastHeartbeat" IS NOT NULL');
    assert.equal(rows.length, 1);
    const [host] = rows;
    assert.equal(host.agentVersion, upgraded ? "2.2.234" : "2.2.232");
    assert.ok(Number(host.lastHeartbeat) > 0 && inspect(agent,"{{.State.Running}}") === "true");
    assert.ok(controlRequests() >= 1, "Agent must complete an authenticated envelope through TLS");
    return host;
  }, 35, 750);
  if (previous) expectedHostId = currentHost.id;
  assert.equal(currentHost.id, expectedHostId, "the restored Agent must keep the host identity");
  stage = (previous ? "331" : "334") + " verify a real IPv4 TCP rule";
  const forwards = () => query("SELECT id, name, \"sourcePort\" FROM forward_rules");
  if (previous) {
    const [host] = query("SELECT id FROM hosts");
    await rpc("rules.create",{hostId:host.id,name:"migration echo fixture",protocol:"tcp",forwardType:"gost",sourcePort:19888,
      targetIp:networkIP(echo),targetPort:19889});
  }
  const persisted = forwards();
  assert.equal(persisted.length,1);
  assert.equal(persisted[0].name,"migration echo fixture");
  await retry(() => docker("exec",panel,"node","-e",`
    const net = require("node:net");
    const socket = net.createConnection({ family: 4, host: process.argv[1], port: 19888 });
    const expected = Buffer.from("ForwardMax recovery TCP evidence");
    let output = Buffer.alloc(0);
    socket.setTimeout(1500, () => socket.destroy(new Error("echo timeout")));
    socket.on("connect", () => socket.write(expected));
    socket.on("data", chunk => {
      output = Buffer.concat([output,chunk]);
      if (output.length >= expected.length) { socket.end(); if (!output.equals(expected)) process.exitCode = 2; }
    });
    socket.on("close", () => { if (!output.equals(expected)) process.exitCode = 1; });
  `,agentIP), 25, 700);
  await sleep(7000);
  const requests = () => Number(docker("exec", caddy,"wc","-l","/tmp/requests.log").split(/\s+/)[0]);
  stage = (previous ? "331" : "334") + " resource sampling";
  const count = requests();
  const controlStart = controlRequests();
  const start = [panel,agent,caddy].map(sample);
  await sleep(30000);
  const [panelCost, agentCost, caddyCost] = [panel,agent,caddy].map((c,i) => compare(start[i],sample(c)));
  const backgroundRequests = requests() - count;
  assert.ok(backgroundRequests > 0 && agentCost.rxTxBytes > 0, "expected control traffic via Caddy");
  // The panel persists liveness on its own schedule. Prove actual ongoing
  // authenticated control traffic and the retained identity independently.
  const controlDuringSample = controlRequests() - controlStart;
  assert.ok(controlDuringSample > 0, "no accepted Agent heartbeat or presence during the measurement");
  const [host] = query('SELECT id,"lastHeartbeat" FROM hosts WHERE id=' + Number(expectedHostId));
  const heartbeat = Number(host?.lastHeartbeat);
  assert.ok(heartbeat > 0 && host.id === expectedHostId, "the original host identity disappeared");
  const heartbeatAgeSeconds = Math.max(0, (Date.now() - (heartbeat > 1e12 ? heartbeat : heartbeat * 1000)) / 1000);
  const sizes = JSON.parse(docker("exec",panel,"node","-e",`
    const fs=require("node:fs"),files=fs.readdirSync("/data",{recursive:true}).map(x=>"/data/"+x).map(f=>fs.statSync(f));
    console.log(JSON.stringify({dbBytes:fs.statSync("/data/forwardx.db").size,dataBytes:files.reduce((s,f)=>s+(f.isFile()?f.size:0),0)}))
  `));
  if (qa) {
    const curr = docker("exec",agent,"sha256sum","/qa/installation.json").split(" ")[0];
    if (previous) originalIdentity=curr;
    assert.equal(curr,originalIdentity);
    assert.equal(docker("network","inspect",id,"--format","{{.Internal}}"),"true");
    assert.equal(docker("network","inspect",id,"--format","{{.EnableIPv6}}"),"false");
    assert.equal(docker("exec",agent,"sh","-ec",`awk '$2=="00000000" {print $1}' /proc/net/route`),"");
  }
  const record = { revision, ...(qa ? {mode,agentVersion:currentHost.agentVersion,identityPreserved:true,internalIPv4:true,viaPanelAssets:upgraded}:{}), version:identity.Config.Labels["org.opencontainers.image.version"],
    tls:true, originalAdmin:true, originalAgent:currentHost.agentVersion, actualTcp:true, cgroups:{cpu:2,memory:1073741824,swap:0}, imageBytes:identity.Size, ...sizes,
    backgroundRequests, controlDuringSample, heartbeatAgeSeconds, panel:panelCost, agent:agentCost, caddy:caddyCost };
  appendFileSync(evidence,JSON.stringify(record)+"\n");
  console.log(record);
  if (upgraded && process.env.QA_MIXED === "1") {
    stage="two live Agent versions with control interruption";
    const {mixed}=await import("./quality-phase-05b/mixed.mjs");
    const result=await mixed({rpc,origin,file,address,launch,baseline,arch,query,docker,agentIP,caddy,networkIP,controlRequests});
    appendFileSync(evidence,JSON.stringify(result)+"\n");
  }
  if (previous) {
    stage = "stop 331 and seal a SQLite snapshot";
    docker("stop",agent,panel);
    const old = file("sealed");
    const data = file("snapshot");
    const restored = file("restore");
    mkdirSync(old,{mode:0o700});
    mkdirSync(data,{mode:0o700});
    mkdirSync(restored,{mode:0o700});
    docker("cp",panel + ":/data",data);
    run("tar","-C",data,"-cf",join(old,"data.tar"),"data");
    writeFileSync(join(old,"image"),baseline + "\n");
    writeFileSync(join(old,"lab.env"),"PANEL_IMAGE=" + baseline + "\n");
    const sha = name => createHash("sha256").update(readFileSync(join(old,name))).digest("hex");
    const files = ["image","lab.env","data.tar"];
    files.forEach(name => chmodSync(join(old,name),0o600));
    writeFileSync(join(old,"SHA256SUMS"), files.map(name=>sha(name)+"  "+name).join("\n")+"\n",{mode:0o600});
    stage = "install snapshot in an independent target volume";
    run("python3","-I","scripts/lib/forwardmax-recovery.py","extract",old,restored,sha("SHA256SUMS"),image,JSON.stringify(
      JSON.parse(docker("image","inspect",image))[0].Config.Labels));
    const loader = docker("create","--network","none","-v",newVol+":/data","--entrypoint","/bin/true",image);
    containers.push(loader);
    docker("cp",join(restored,"data")+"/.",loader+":/data");
  }
  close();
}
try {
  stage = "pull the fixed 331 OCI image";
  docker("pull",baseline);
  stage = "pull the fixed Caddy OCI image";
  docker("pull",proxy);
  stage = "prepare an isolated IPv4 lab";
  docker("network","create","--internal",id);
  echo = docker("run","-d","--network",id,"--entrypoint","node",image,"-e",
    'require("node:net").createServer(socket => socket.pipe(socket)).listen(19889,"0.0.0.0")');
  for (const volume of [oldVol,newVol]) {
    docker("volume","create",volume);
    volumes.push(volume);
  }
  if (qa) mkdirSync(file("identity"),{mode:0o700});
  await measure(baseline,true);
  await measure(image,false);
  if (qa) {
    await measure(image,false,"node");
    await measure(baseline,false,"rollback");
  }
} catch (error) {
  logFailure(error);
  process.exitCode = 1;
} finally {
  try { close(); } catch {}
  if (echo) try { docker("rm","-fv",echo); } catch {}
  for (const volume of volumes) try { docker("volume","rm",volume); } catch {}
  try { docker("network","rm",id); } catch {}

  rmSync(tmp,{recursive:true,force:true});
}
