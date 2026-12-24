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
        await r.executeRaw('UPDATE hosts SET "clientEntryAddresses" = ? WHERE id = 10', ['{"enabled":true,"entries":[{"label":"IEPL","address":"192.0.2.55","enabled":true}]}']);
        await r.executeRaw('UPDATE forward_rules SET "ipv4Only" = 1 WHERE id = 30');
        await r.executeRaw('UPDATE hosts SET "geoCity" = ?, "geoSource" = ? WHERE id = 10', ['香港','manual']);
        await r.executeRaw('UPDATE forward_rules SET "clientEntryAddress" = ? WHERE id = 30', ['entry.fixture.example']);
        const { saveHostQuota } = await import('./server/repositories/hostQuotaRepository.ts');
        await saveHostQuota({hostId:10, config:{mode:'monthly',limitBytes:2e9}, revision:0, calibrateBytes:12345});
        const legacyRule = {userId:1,hostId:10,name:'historical',publicIp:'192.0.2.10',targetIP:'192.0.2.30',
          targetPort:8001,port:18900,credential:'retained-legacy-secret',revision:4,state:'enabled',usage:'{"in":42}'};
        const realityId = await r.insertAndGetId('reality_resources', {userId:1,hostId:10,name:'old TCP',coverIP:'192.0.2.70',serverName:'cover.fixture.example'});
        await r.insertAndGetId('reality_rules', {...legacyRule,resourceId:realityId,ruleKey:'1'.repeat(32)});
        const hyId = await r.insertAndGetId('hysteria_resources', {userId:1,hostId:10,name:'old QUIC',resourceKey:'2'.repeat(32),
          publicIp:'192.0.2.10',serverName:'quic.fixture.example'});
        await r.insertAndGetId('hysteria_rules', {...legacyRule,resourceId:hyId,ruleKey:'3'.repeat(32),reservedPort:18900,hopPorts:4});
        await r.insertAndGetId('https_proxy_domains', {domain:'proxy.fixture.example',zoneId:'5'.repeat(32),credential:'retained-dns-secret',enabled:true});
        await r.insertAndGetId('https_proxy_domain_grants', {userId:1});
        const { ingestProxyTraffic } = await import('./server/httpsProxyTraffic.ts');
        await ingestProxyTraffic(new Set(['4'.repeat(32)]), [
          {id:'4'.repeat(32),epoch:'6'.repeat(32),total:{in:400,out:600},days:{}}
        ]);
        await r.insertAndGetId('https_proxies', {userId:1,hostId:10,name:'unchanged HTTPS',domain:'https.fixture.example',
          environment:'custom',publicIp:'192.0.2.10',resourceKey:'4'.repeat(32),port:18901,credential:'existing-https-secret'});
        await r.executeRaw("INSERT INTO monitoring_events (id,businessId,ruleId,hostId,type,details) VALUES (40,20,30,10,'bandwidth_burst',?)", ['{"instanceId":30}']);
        await r.insertAndGetId('monitoring_protocol_history', {
          ruleId:30, bucketAt:1790000100000, windowMs:1000, peakMbps:6.4,
          udpIn:800000, udpOut:0, udpPeak:6.4,
        });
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
          const {protocolHistory, ProtocolHistory} = await import('./server/monitoringProtocolHistory.ts');
          const history = new ProtocolHistory();
          const udp = {rx:6.4,tx:0,bytesRx:800000,bytesTx:0};
          const at = 1790000100000;
          // Replay the imported interval and a new one through the actual target dialect.
          history.observe(30, [at, at+300000].map(at => ({at, intervalMs:1000, ...udp, udp})));
          const [imported] = await protocolHistory(30, at);
          assert.equal(imported?.udp?.bytesRx, 800000);
          await history.flush(at+700000);
          const windows = await protocolHistory(30, at);
          assert.equal(windows.length, 2);
          for (const w of windows) {
            assert.equal(w.tcp,null);
            assert.equal(w.udp?.rx,6.4);
            assert.equal(w.udp?.bytesTx,0);
            assert.ok(Math.abs(w.peak-6.4)<0.001);
          }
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
          const { quoteIdentifier: q } = await import('./server/dbCompat.ts');
          const { legacyRetirementPresence, retireLegacyRule } = await import('./server/legacyForwarding.ts');
          const { isPortUsedOnHost } = await import('./server/repositories/tunnelRepository.ts');
          const [host] = await r.queryRaw('SELECT * FROM hosts WHERE id = 10');
          const aliases = typeof host.clientEntryAddresses === 'string' ? JSON.parse(host.clientEntryAddresses) : host.clientEntryAddresses;
          assert.equal(aliases.entries[0].address, '192.0.2.55');
          assert.equal(host.geoCity, '香港');
          assert.equal(host.geoSource, 'manual');
          const [quota] = await r.queryRaw('SELECT ledger FROM host_quota_plans WHERE ' + q('hostId') + ' = ?', [10]);
          const ledger = JSON.parse(quota.ledger);
          assert.equal(ledger.config.limitBytes, 2e9);
          assert.equal(ledger.offset, 12345);
          const [rule] = await r.queryRaw('SELECT * FROM forward_rules WHERE id = 30');
          assert.ok(rule.ipv4Only === 1 || rule.ipv4Only === true);
          assert.equal(rule.clientEntryAddress, 'entry.fixture.example');
          const [proxy] = await r.queryRaw('SELECT credential FROM https_proxies WHERE ' + q('resourceKey') + ' = ?', ['4'.repeat(32)]);
          assert.equal(proxy.credential, 'existing-https-secret');
          const { platformDomains, domainGrantIds } = await import('./server/httpsProxyDomains.ts');
          const [domain] = await platformDomains();
          assert.equal(domain.domain, 'proxy.fixture.example');
          assert.equal(domain.credential, 'retained-dns-secret');
          assert.deepEqual((await domainGrantIds()).map(grant => Number(grant.userId)), [1]);
          const { proxyTrafficRows, summarizeProxyTraffic } = await import('./server/httpsProxyTraffic.ts');
          assert.equal(summarizeProxyTraffic(await proxyTrafficRows(['4'.repeat(32)]),10,true).lifetime,1000);

          assert.equal(await isPortUsedOnHost(10, 18903, undefined, 'udp'), true);
          assert.equal(await isPortUsedOnHost(10, 18900, undefined, 'tcp'), true);
          const id = '1'.repeat(32);
          await retireLegacyRule('reality',id);
          const presence = { realityVersion:1,hysteriaVersion:1 };
          assert.deepEqual(await legacyRetirementPresence(10,presence), {rules:[{id,revision:5,state:'delete'}],forget:[]});
          await legacyRetirementPresence(10,{...presence,realityReports:[{id,revision:5,phase:'deleted'}]});
          assert.equal(await isPortUsedOnHost(10, 18900, undefined, 'tcp'), false);
          assert.equal(await isPortUsedOnHost(10, 18903, undefined, 'udp'), true);
          console.log('legacy retirement, IEPL attributes and existing HTTPS verified');
          console.log('shadow telemetry and decision persistence verified');
        } finally { await r.closeDatabase(); }
      `], { timeout: 45_000, encoding: "utf8", env: { ...process.env, DATABASE_TYPE: "", SQLITE_PATH: "",
        DATABASE_CONFIG_PATH: configPath, FORWARDMAX_TEST_MONITORING_KIND: kind } });
      assert.equal(verification.status, 0, verification.stderr);
      assert.match(verification.stdout, /shadow telemetry and decision persistence verified/);
      assert.match(verification.stdout, /legacy retirement, IEPL attributes and existing HTTPS verified/);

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
