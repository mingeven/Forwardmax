import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { clientEntryAddressSchema, clientEntryChoices } from "../shared/clientEntryAddresses";
import { quotaConfigSchema } from "../shared/hostQuota";
import { changeQuota, observeQuota, quotaPeriod, quotaView } from "./hostQuota";

test("entry selection prefers configured DNS and follows the host until overridden", () => {
  const host = { entryIp: "First.example.NET", ipv4: "192.0.2.10", clientEntryAddresses: {
    enabled: true, defaultIndex: 0, entries: [
      { address: "192.0.2.55", label: "IEPL", enabled: true },
      { address: "third.example.net", label: "三网", enabled: true },
      { address: "not-active.example.net", label: "离线", enabled: false },
    ],
  }};
  assert.deepEqual(clientEntryChoices(host).map(x => x.value),
    ["first.example.net", "third.example.net", "192.0.2.55"]);
  assert.equal(clientEntryChoices({ipv4:"198.51.100.9"})[0].value, "198.51.100.9");
  assert.equal(clientEntryChoices({ipv4:"198.51.100.9"}, null, "override.example.net")[0].value, "override.example.net");
  assert.equal(clientEntryAddressSchema.safeParse("2001:db8::1").success, false);
  assert.equal(clientEntryAddressSchema.safeParse("https://example.net:443/").success, false);
});

test("quota handles local month end, counter generations and calibration", () => {
  const config = quotaConfigSchema.parse({mode:"monthly", direction:"max", limitBytes:1000, resetDay:31, timeZone:"Asia/Shanghai"});
  assert.deepEqual(quotaPeriod(config,"2028-03-01"),{start:"2028-02-29", end:"2028-03-31",active:true});
  const start = Date.parse("2028-02-29T15:55:00Z");
  const sample = (seconds: number, rx: number, tx: number, identity = "boot-1") => ({
    at: start + seconds * 1000, rx, tx, identity, nic:"eth0",
  });
  const state = changeQuota(null,config,sample(0,2000,3000),start,700);
  observeQuota(state,sample(1,2100,3010),start+1000);
  assert.equal(quotaView(state,start+1000).used,800);
  observeQuota(state,sample(2,2110,3070),start+2000);
  assert.equal(quotaView(state,start+2000).used,810,"charge larger direction across the cycle");
  observeQuota(state,sample(2,99999,99999),start+2000);
  assert.equal(quotaView(state,start+2000).used,810,"same timestamp is ignored");
  observeQuota(state,sample(3,0,0,"boot-2"),start+3000);
  assert.equal(quotaView(state,start+3000).used,810);
  assert.equal(quotaView(state,start+3000).partial,true);
  assert.equal(quotaView(state,start+3000).estimate,null);
  assert.equal(quotaView(state,Date.parse("2028-03-30T16:00:01Z")).used,null);
  assert.equal(quotaView(changeQuota(state,config,null,start+4000,400),start+4000).used,400);
});

test("an administrator can replace and restore one fixed exit while preserving independent rules", async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(),"forwardmax-332-exit-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.DATABASE_CONFIG_PATH = path.join(dir,"db.json");
  process.env.SQLITE_PATH = path.join(dir,"test.db");
  const r = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const { previewExitReplacement, applyExitReplacement } = await import("./tunnelExitReplacement");
  t.after(async () => { await r.closeDatabase(); fs.rmSync(dir,{recursive:true,force:true}); });
  await r.connectDatabase({type:"sqlite",sqlite:{path:process.env.SQLITE_PATH}});
  await ensureDatabaseSchema();
  for (const id of [1,2,3]) {
    await r.insertAndGetId("hosts",{id,userId:1,name:"fixture "+id,ip:"192.0.2."+id,ipv4:"192.0.2."+id,
      isOnline:true,lastHeartbeat:Math.floor(Date.now()/1000),agentToken:"abcdef".repeat(10),agentVersion:"2.2.232"});
  }
  await r.insertAndGetId("tunnels",{id:4,name:"fixed",mode:"forwardx",forwardxVersion:"v1", entryHostId:1,
    exitHostId:2,listenPort:19900,userId:1,isRunning:true});
  await r.insertAndGetId("forward_rules",{id:5,name:"affected",hostId:1,tunnelId:4,sourcePort:20700,targetIp:"192.0.2.50",
    targetPort:10000,userId:1,forwardType:"gost",isRunning:true,quotaUsedIn:7777});
  await r.insertAndGetId("forward_rules",{id:6,name:"unchanged",hostId:1,sourcePort:20701,targetIp:"192.0.2.51",
    targetPort:10000,userId:1,forwardType:"gost",isRunning:true});
  const pair = {oldHostId:2,newHostId:3,rollback:false};
  const previews = await previewExitReplacement(pair);
  assert.deepEqual(previews.map(p => p.rules.map(r => r.id)),[[5]]);
  assert.deepEqual(previews[0].blockers,[]);
  const refresh = t.mock.fn(async () => {});
  const apply = (p: typeof pair, revision: string) => applyExitReplacement({
    ...p, confirmInterruption:true,items:[{tunnelId:4,revision}],
  },refresh);
  assert.equal((await apply(pair,"0".repeat(64)))[0].ok,false);
  assert.equal(refresh.mock.callCount(),0);
  const changed = await apply(pair,previews[0].revision);
  assert.equal(changed[0].ok,true, JSON.stringify(changed));
  assert.equal(refresh.mock.callCount(),1);
  const read = async () => (await r.queryRaw<{exitHostId:number}>('SELECT "exitHostId" FROM tunnels WHERE id=4'))[0].exitHostId;
  assert.equal(await read(),3);
  assert.deepEqual(await r.queryRaw('SELECT id,"isRunning","quotaUsedIn" FROM forward_rules ORDER BY id'),
    [{id:5,isRunning:0,quotaUsedIn:7777},{id:6,isRunning:1,quotaUsedIn:null}]);
  const undo = {...pair,rollback:true};
  const [previous] = await previewExitReplacement(undo);
  assert.deepEqual(previous.blockers,[]);
  assert.equal((await apply(undo,previous.revision))[0].ok,true);
  assert.equal(await read(),2);
  assert.deepEqual(await previewExitReplacement(undo),[]);
});
