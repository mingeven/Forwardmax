import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { docker } from "./phase031-lab.mjs";
import { retry } from "./phase031-workload.mjs";

const key = "smart-balancing:v1:config";
const sqlite = (lab, script) => docker("exec", lab.panel, "node", "-e",
  'const Database = require("better-sqlite3"); const db = new Database("/data/forwardx.db"); ' + script);
const logSnapshot = (lab, hostId = 0, since = 0) => sqlite(lab, `const data = db.prepare("SELECT value FROM system_settings WHERE key LIKE 'smart-balancing:v1:log:%'").all()
  .map(row => JSON.parse(row.value)).sort((a,b) => b.at - a.at);
  const resource = ${JSON.stringify("node:" + hostId)};
  const eligible = record => record?.policies.flatMap(rule => rule.candidates).filter(path => path.resources.includes(resource)) ?? [];
  console.log(JSON.stringify({ latest:data[0]?.at ?? 0, count:data.length, offline:data.some(record =>
    record.at >= ${Number(since)} && eligible(record).some(path => path.reasons.includes("offline"))),
    latestPaths: eligible(data[0]).length, latestOffline: eligible(data[0]).some(path => path.reasons.includes("offline")) }));`).then(JSON.parse);

const fingerprint = lab => sqlite(lab, `const objects = [
  db.prepare("SELECT id, hostId, tunnelId, sourcePort, targetIp, targetPort, protocol, forwardType, isEnabled FROM forward_rules ORDER BY id").all(),
  db.prepare("SELECT id, entryHostId, exitHostId, entryGroupId, exitGroupId, connectHost, listenPort, isEnabled, loadBalanceEnabled FROM tunnels ORDER BY id").all(),
]; console.log(require("node:crypto").createHash("sha256").update(JSON.stringify(objects)).digest("hex"));`);

export function createShadowChecks({ lab, rules, rpc, post, evidence }) {
  let routeDigest;
  let initialLog;
  let offlineObserved = false;
  let faultRecovered = false;
  let agentRecovered = false;

  return {
    async configure() {
      const groups = [
        { id: 1, name: "Fixture entries", role: "entry", members: lab.entry.map(node => ({ hostId: node.id })) },
        { id: 2, name: "Fixture exits", role: "exit", members: lab.exit.map(node => ({ hostId: node.id })) },
      ];
      const paths = lab.entry.flatMap(entry => lab.exit.map(exit => ({
        id: entry.id * 100 + exit.id, name: entry.label + "-" + exit.label,
        entryGroupId: 1, exitGroupId: 2, entryHostId: entry.id, exitHostId: exit.id,
        tunnelId: exit.tunnelIds.get(entry.id), exitAddress: exit.ip, protocols: ["tcp", "udp"],
        targetAllowlist: lab.exit.map(node => node.ip),
      })));
      for (const node of lab.nodes) {
        const iface = await lab.iface(node.name, node.ip);
        await post("monitoring.capacity", { hostId: node.id, config: { ratedIn: 1000, ratedOut: 1000, interface: iface, roles: [node.role] } });
      }
      const config = { mode: "shadow", groups, paths, rules: rules.map(rule => ({ ruleId: rule.id,
        pathIds: paths.map(path => path.id), ...(rule.source === "fxp-entry-v1" ? { recommendProtocol: "tcp" } : {}) })),
        capacity: { upstreams: [{ id: 1, name: "Shared entries", hosts: lab.entry.map(node => node.id), uploadMbps: 400, downloadMbps: 400 }] } };
      routeDigest = await fingerprint(lab);
      assert.equal(await rpc("smartBalancing.config").then(config => config.mode), "off");
      await post("smartBalancing.save", config);
      const baseline = await retry(async () => {
        const overview = await rpc("smartBalancing.overview");
        assert.equal(overview.state, "ready");
        assert.equal(overview.latest?.decisions.length, 120);
        const eligible = overview.latest.decisions.filter(row => row.proposed !== null && row.recommendProtocol === "tcp");
        const reasons = overview.latest.decisions.find(row => row.ruleId === rules[1].id)?.alternatives
          .map(row => ({ id: row.id, reasons: row.reasons }));
        assert.ok(eligible.length > 0, "live eligible paths required " + JSON.stringify(reasons));
        return overview.latest;
      }, 160, 2000);
      const logs = await rpc("smartBalancing.logs");
      assert.equal(logs[0].count, 120);
      const constrained = await rpc("smartBalancing.replay", { at: logs[0].at, peakMbps: 1000, reservePercent: 95 });
      assert.ok(constrained.decisions.every(row => row.proposed === null));
      assert.ok(constrained.decisions.some(row => row.alternatives.some(path => path.reasons.includes("capacity-insufficient"))));
      assert.equal(await fingerprint(lab), routeDigest);
      initialLog = (await logSnapshot(lab)).latest;
      evidence("shadow-live", { at: baseline.at, rules: baseline.decisions.length, recommended: logs[0].recommended,
        constrained: constrained.decisions.length, routeDigest });
    },
    async checkOffline(hostId) {
      const started = Date.now();
      const report = await retry(async () => {
        const sample = await logSnapshot(lab, hostId, started);
        assert.ok(sample.offline, "decision worker must observe the disconnected host");
        return sample;
      }, 130, 2000);
      offlineObserved = true;
      evidence("shadow-offline", { hostId, ...report, offlineObserved });
    },
    async checkAgentRecovery(hostId) {
      const recoveredAt = Date.now();
      const report = await retry(async () => {
        const sample = await logSnapshot(lab, hostId);
        assert.ok(sample.latest >= recoveredAt && sample.latestPaths > 0 && !sample.latestOffline);
        return sample;
      }, 55, 2000);
      agentRecovered = true;
      evidence("shadow-agent-recovered", { hostId, ...report });
    },
    async checkFailure() {
      // Corrupt only the scheduler setting in this disposable panel. Leave every route untouched.
      const prior = await sqlite(lab, `const key=${JSON.stringify(key)}; const old = db.prepare("SELECT value FROM system_settings WHERE key=?").get(key);
        db.prepare("UPDATE system_settings SET value=? WHERE key=?").run("{",key); console.log(old.value);`);
      try {
        await wait(17_000);
        const at = (await logSnapshot(lab)).latest;
        await wait(18_000);
        assert.equal((await logSnapshot(lab)).latest, at, "invalid scheduler state must fail closed");
      } finally {
        await sqlite(lab, `db.prepare("UPDATE system_settings SET value=? WHERE key=?").run(${JSON.stringify(prior)},${JSON.stringify(key)});`);
      }
      const stopped = (await logSnapshot(lab)).latest;
      const logs = await retry(async () => {
        const current = await logSnapshot(lab);
        assert.ok(current.latest > stopped, "scheduler must recover after restoring valid configuration");
        return current;
      }, 40, 2000);
      faultRecovered = true;
      evidence("shadow-worker-recovered", { ...logs, faultRecovered });
    },
    async finish() {
      const latest = await logSnapshot(lab);
      assert.ok(latest.latest > initialLog && latest.count <= 16);
      assert.ok(offlineObserved && agentRecovered && faultRecovered);
      assert.equal(await fingerprint(lab), routeDigest);
      evidence("shadow-soak-complete", { routeDigest, routeChanges: 0, logs: latest.count, offlineObserved, agentRecovered, faultRecovered });
    },
  };
}
