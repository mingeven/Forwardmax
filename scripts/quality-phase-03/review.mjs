// SQLite only, separate disposable file. No server, scheduler or network worker.
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync,statSync,unlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {performance} from "node:perf_hooks";
const dir=mkdtempSync(tmpdir()+"/fmq3-");
const path=dir+"/sqlite";
Object.assign(process.env,{DATABASE_TYPE:"sqlite",DATABASE_CONFIG_PATH:dir+"/db.json",SQLITE_PATH:path});
const load=async name=>{
 const begin=performance.now();
 const mod=await import("../../server/"+name+".ts");
 console.log(JSON.stringify({module:name,importMs:performance.now()-begin,rss:process.memoryUsage().rss}));
 return mod;
};
const record=x=>console.log(JSON.stringify(x));
const db=await load("dbRuntime");
try{
 await db.connectDatabase({type:"sqlite",sqlite:{path}});
 await (await load("dbSchema")).ensureDatabaseSchema();
 const {ProtocolHistory,protocolHistory}=await load("monitoringProtocolHistory");
 const {setSetting}=await load("repositories/settingsRepository");
 const {cleanOldTrafficStats,getTrafficSeriesByRule}=await load("repositories/metricsRepository");
 const {cleanMonitorHistory}=await load("operationsMonitor");
 const point=(at,rx)=>({at,intervalMs:1000,rx,tx:0,bytesRx:rx*125000,bytesTx:0,udp:{rx,tx:0,bytesRx:rx*125000,bytesTx:0}});
 await setSetting("traffic-billing-rule-usage-v1","backfilled");
 const now=Date.now(), history=new ProtocolHistory();
 for(const days of [31,15,5,1]){
  const at=now-days*86400000;
  await db.executeRaw("INSERT INTO traffic_stats(ruleId,hostId,bytesIn,bytesOut,recordedAt) VALUES (7,2,800000,0,?)",[Math.floor(at/1000)]);
  history.observe(7,[point(at,6.4)]);
 }
 await history.flush(now);
 const view=async phase=>{
  const start=now-32*86400000;
  const combined=await getTrafficSeriesByRule(7,{bucketMinutes:30,since:new Date(start)});
  const part=await protocolHistory(7,start);
  record({phase,combined:combined.map(x=>Math.round((now-x.bucket.getTime())/86400000)),protocol:part.map(x=>Math.round((now-x.at)/86400000))});
 };
 await view("before");await cleanOldTrafficStats(72);await cleanMonitorHistory();await view("after");
 const first=new ProtocolHistory();
 first.observe(1,[point(1000,6.4),point(2000,12)]);
 await first.flush(359999);
 assert.equal((await protocolHistory(1,0)).length,0);
 const restart=new ProtocolHistory();
 restart.observe(1,[point(3000,6.4)]);
 await restart.flush(360000);
 const ctrl=new ProtocolHistory();ctrl.observe(2,[point(1000,6.4),point(2000,12),point(3000,6.4)]);
 ctrl.observe(3,[point(1000,7),{...point(2000,0),udp:null,tcp:point(2000,12).udp}]);
 await ctrl.flush(360000);
 record({afterReplacement:await protocolHistory(1,0),continuous:await protocolHistory(2,0),partial:await protocolHistory(3,0)});
 const offered=new ProtocolHistory();
 for(let bucket=1;bucket<=4;bucket++)for(let id=1;id<=4096;id++)offered.observe(id,[point(bucket*300000+1000,6.4)]);
 const lengths=()=>[path,path+"-wal"].map(x=>statSync(x,{throwIfNoEntry:false})?.size||0);
 const sizes=lengths();
 const start=performance.now(),flush=offered.flush(1700000);
 const waits=await Promise.all(Array.from({length:24},async()=>{await db.queryRaw("SELECT 1");return performance.now()-start;}));
 await flush;
 record({offered:16384,rows:await db.queryRaw("select bucketAt,count(*) as n from monitoring_protocol_history where bucketAt>=300000 and bucketAt<1700000 group by bucketAt order by bucketAt"),waitMs:waits,wallMs:performance.now()-start,dbWalBefore:sizes,dbWalAfter:lengths()});
 for(const hold of [0,60,200]){
  const p=spawn(process.execPath,["-e",'const d=require("better-sqlite3")(process.argv[1]);d.exec("BEGIN IMMEDIATE");console.log("held");setTimeout(()=>{d.exec("ROLLBACK");d.close()},+process.argv[2])',path,String(hold)]);
  const ended=once(p,"close");await once(p.stdout,"data");
  const start=performance.now();
  const tick=new Promise(resolve=>setImmediate(()=>resolve(performance.now()-start)));
  await db.executeRaw("UPDATE traffic_stats SET bytesIn=bytesIn WHERE ruleId=7");
  record({writerLockMs:hold,updateMs:performance.now()-start,eventLoopMs:await tick});assert.equal((await ended)[0],0);
 }
 const env=process.env;
 delete env.FORWARDMAX_ISOLATED_EXIT_EXECUTION;
 delete env.FORWARDMAX_ISOLATED_EXIT_RESILIENCE;
 const auth=env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE=dir+"/synthetic.json";
 const {productionExitAuthorization}=await load("smartBalancing/exitAuthorization");
 const {exitExecutionConfig,saveExitExecutionConfig,agentExitPolicies}=await load("smartBalancing/exitExecution");
 const scope={tunnelId:1,entryHostId:2,deviceGroupId:4,rules:[{id:5,target:"11.77.0.2:443"}],exits:[{hostId:6,endpoint:"11.77.0.1:8080"},{hostId:7,endpoint:"11.77.0.1:8081"}]};
 const write=id=>writeFileSync(auth,JSON.stringify({authorizationId:id,tunnels:[scope]}),{mode:0o600});
 const fresh=()=>execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",'import {productionExitAuthorization as a} from "./server/smartBalancing/exitAuthorization.ts";console.log(a()?.authorizationId??"absent")'],{encoding:"utf8"}).trim();
 write("synthetic-a");assert.equal(productionExitAuthorization()?.authorizationId,"synthetic-a");
 write("synthetic-b");record({rotate:productionExitAuthorization()?.authorizationId,reload:fresh()});
 unlinkSync(auth);record({unlink:productionExitAuthorization()?.authorizationId,reload:fresh()});
 await saveExitExecutionConfig(exitExecutionConfig.parse({mode:"off"}));
 const off=agentExitPolicies(2,true,"production");assert.deepEqual(off,[]);
 record({explicitOff:off,unsupported:agentExitPolicies(2,false,"production")===undefined});
} finally{await db.closeDatabase();rmSync(dir,{recursive:true,force:true});}
