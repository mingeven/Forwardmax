import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import mysql from "mysql2/promise";
import pg from "pg";

for (const kind of ["mysql", "postgresql"] as const) {
  const connection = process.env[kind === "mysql" ? "FORWARDMAX_TEST_MONITORING_MYSQL" : "FORWARDMAX_TEST_MONITORING_POSTGRES"];
  test(`monitoring tables and references survive actual SQLite to ${kind} switch`, { skip: !connection, timeout: 120_000 }, async () => {
    const url = new URL(connection!);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/forwardmax_monitoring_acceptance", "use a reserved disposable database");
    assert.equal(url.protocol, kind === "mysql" ? "mysql:" : "postgresql:");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fwx-monitor-switch-"));
    const credentials = { host: url.hostname, port: Number(url.port), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
    const target = { type: kind, [kind]: credentials };
    const sourcePath = path.join(scratch, "source.sqlite");
    const configPath = path.join(scratch, "config.json");
    try {
      // The schema dialect is resolved during module loading.
      fs.writeFileSync(configPath, JSON.stringify({ type: "sqlite", sqlite: { path: sourcePath } }), { mode: 0o600 });
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
        import assert from 'node:assert/strict';
        import {setTimeout as wait} from 'node:timers/promises';
        import * as r from './server/dbRuntime.ts';
        import {ensureDatabaseSchema} from './server/dbSchema.ts';
        import {startDatabaseSwitch,getDatabaseSwitchJob} from './server/databaseSwitch.ts';
        const { saveBalancingConfig } = await import('./server/smartBalancing/service.ts');
        const { balancingConfig } = await import('./shared/smartBalancing.ts');
        const config={type:'sqlite',sqlite:{path:process.env.FORWARDMAX_TEST_MONITORING_SOURCE}};
        await r.connectDatabase(config);
        await ensureDatabaseSchema();
        await r.executeRaw("INSERT INTO users (id,username,password,role) VALUES (1,'fixture','fixture','admin')");
        await r.executeRaw("INSERT INTO hosts (id,name,ip,userId,monitoringConfig) VALUES (10,'entry','192.0.2.10',1,?)", ['{"ratedIn":50}']);
        await r.executeRaw("INSERT INTO hosts (id,name,ip,userId) VALUES (11,'exit','192.0.2.11',1)");
        await r.executeRaw("INSERT INTO tunnels (id,name,userId,entryHostId,exitHostId,mode,connectHost,listenPort) VALUES (50,'fixture tunnel',1,10,11,'forwardx','192.0.2.11',18050)");
        await r.executeRaw("INSERT INTO monitoring_businesses (id,code,name) VALUES (20,'LAB','Monitor')");
        await r.executeRaw("INSERT INTO forward_rules (id,hostId,userId,name,sourcePort,targetIp,targetPort,monitoringBusinessId,tunnelId) VALUES (30,10,1,'stream',8000,'192.0.2.30',8001,20,50)");
        await r.executeRaw("INSERT INTO monitoring_events (id,businessId,ruleId,hostId,type,details) VALUES (40,20,30,10,'bandwidth_burst',?)", ['{"instanceId":30}']);
        await saveBalancingConfig(balancingConfig.parse({mode:'shadow',
          groups:[{id:1,name:'entry',role:'entry',members:[{hostId:10}]},{id:2,name:'exit',role:'exit',members:[{hostId:11}]}],
          paths:[{id:50,name:'unknown path',entryGroupId:1,exitGroupId:2,entryHostId:10,exitHostId:11,tunnelId:50,
            exitAddress:'192.0.2.11',protocols:['tcp'],targetAllowlist:['192.0.2.30']}],
          rules:[{ruleId:30,pathIds:[50]}],
        }));
        const job=startDatabaseSwitch(JSON.parse(process.env.FORWARDMAX_TEST_MONITORING_TARGET));
        for (let i=0; i<200; i++) {
          const latest=getDatabaseSwitchJob(job.id);
          assert.notEqual(latest.status,'failed',latest.errorDetail || latest.error);
          if(latest.status==='success') {
            assert.equal(r.readDatabaseConfig().type,process.env.FORWARDMAX_TEST_MONITORING_KIND);
            console.log('monitoring database switch completed');
            break;
          }
          await wait(125);
        }
      `], { timeout: 60_000, encoding: "utf8", env: { ...process.env, DATABASE_TYPE: "", SQLITE_PATH: "",
        DATABASE_CONFIG_PATH: configPath, FORWARDMAX_TEST_MONITORING_SOURCE: sourcePath,
        FORWARDMAX_TEST_MONITORING_TARGET: JSON.stringify(target), FORWARDMAX_TEST_MONITORING_KIND: kind } });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /monitoring database switch completed/);

      const verification = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
        import assert from 'node:assert/strict';
        import * as r from './server/dbRuntime.ts';
        import { getBalancingTelemetry } from './server/repositories/monitoringRepository.ts';
        import { balancingStatus, readBalancingConfig, readDecisionLogs, runBalancingCycle } from './server/smartBalancing/service.ts';
        const config=r.readDatabaseConfig();
        assert.equal(config.type, process.env.FORWARDMAX_TEST_MONITORING_KIND);
        await r.connectDatabase(config);
        try {
          assert.equal((await readBalancingConfig()).mode, 'shadow');
          const telemetry = await getBalancingTelemetry([10, 11], [50], [30]);
          assert.deepEqual(telemetry.hosts.map(host => host.id).sort(), [10, 11]);
          assert.equal(telemetry.rules[0]?.id, 30);
          assert.equal(telemetry.rules[0]?.business?.id, 20);
          assert.equal(telemetry.tunnels[0]?.id, 50);
          await runBalancingCycle();
          const status = balancingStatus();
          assert.equal(status.state, 'ready');
          assert.equal(status.latest.capacity['node:10'], null);
          assert.equal(status.latest.decisions[0].proposed, null);
          assert.ok(status.latest.decisions[0].alternatives[0].reasons.includes('probe-unavailable'),
            JSON.stringify(status.latest.decisions[0].alternatives[0].reasons));
          assert.equal((await readDecisionLogs())[0].outcome[0].ruleId, 30);
          console.log('shadow telemetry and decision persistence verified');
        } finally { await r.closeDatabase(); }
      `], { timeout: 45_000, encoding: "utf8", env: { ...process.env, DATABASE_TYPE: "", SQLITE_PATH: "",
        DATABASE_CONFIG_PATH: configPath, FORWARDMAX_TEST_MONITORING_KIND: kind } });
      assert.equal(verification.status, 0, verification.stderr);
      assert.match(verification.stdout, /shadow telemetry and decision persistence verified/);

      const quote = (name: string) => kind === "mysql" ? "`" + name + "`" : '"' + name + '"';
      const sql = `SELECT h.${quote("monitoringConfig")} AS capacity, b.code, r.${quote("monitoringBusinessId")} AS business,
        e.${quote("businessId")} AS event_business, e.${quote("ruleId")} AS event_rule, e.${quote("hostId")} AS event_host, e.details
        FROM monitoring_events e JOIN forward_rules r ON r.id = e.${quote("ruleId")}
        JOIN monitoring_businesses b ON b.id = e.${quote("businessId")} JOIN hosts h ON h.id = e.${quote("hostId")} WHERE e.id = 40`;
      let rows;
      if (kind === "mysql") {
        const client = await mysql.createConnection(credentials);
        try { [rows] = await client.query(sql); } finally { await client.end(); }
      } else {
        const client = new pg.Client({ ...credentials, connectionTimeoutMillis: 5000 });
        await client.connect();
        try { rows = (await client.query(sql)).rows; } finally { await client.end(); }
      }
      assert.ok(Array.isArray(rows) && rows.length === 1);
      const row = rows[0] as Record<string, unknown>;
      assert.equal(row.code, "LAB");
      assert.deepEqual([row.business, row.event_business, row.event_rule, row.event_host].map(Number), [20, 20, 30, 10]);
      assert.equal(JSON.parse(String(row.details)).instanceId, 30);
      assert.equal(JSON.parse(String(row.capacity)).ratedIn, 50);
    } finally {
      fs.rmSync(scratch, { force: true, recursive: true });
    }
  });
}
