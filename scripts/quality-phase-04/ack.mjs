// Discard the success response in the server immediately before writing it.
// A real process exit prevents any in-memory deduplication carrying over.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import http from "node:http";
import express from "express";
const stage=process.argv[2],kind=process.env.QA_ACK_KIND||"sqlite";
assert.ok(["mysql","postgresql","sqlite"].includes(kind));
if(kind!=="sqlite")assert.equal(process.env.GITHUB_ACTIONS,"true");
const mysql=kind==="mysql";
const external={host:"127.0.0.1",port:mysql?3306:5432,user:mysql?"root":"postgres",
 password:process.env.QA_DISPOSABLE_PASSWORD,database:"quality_ack4"};
// Isolate the three process lifetimes from migration fixtures in other schemas.
if(!stage&&kind!=="sqlite"){
 if(mysql){
  const client=await (await import("mysql2/promise")).default.createConnection({...external,database:"mysql"});
  await client.query("CREATE DATABASE quality_ack4");await client.end();
 }else{
  const client=new (await import("pg")).default.Client({...external,database:"postgres"});
  await client.connect();await client.query("CREATE DATABASE quality_ack4");await client.end();
 }
}
if(!stage){
 const dir=mkdtempSync(tmpdir()+"/fm4-ack-");
 try{
  for(const phase of ["lose","replay","next"]){
   const r=spawnSync(process.execPath,["--import","tsx",process.argv[1],phase],{
    stdio:"inherit",timeout:20000,env:{...process.env,DATABASE_TYPE:kind,SQLITE_PATH:dir+"/db",DATABASE_CONFIG_PATH:dir+"/config.json"}});
   assert.equal(r.status,phase==="lose"?71:0);
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
}else{
 const db=await import("../../server/dbRuntime.ts");
 await db.connectDatabase(kind==="sqlite"?{type:"sqlite",sqlite:{path:process.env.SQLITE_PATH}}:{type:kind,[kind]:external});
 const sql=s=>kind==="postgresql"?s.replace(/\b[a-z]+[A-Z]\w*\b/g,k=>'"'+k+'"'):s;
 const execute=(text,params)=>db.executeRaw(sql(text),params);
 const query=text=>db.queryRaw(sql(text));
 await (await import("../../server/dbSchema.ts")).ensureDatabaseSchema();
 const key="fixture-"+process.pid.toString().padStart(12,"0");
 if(stage==="lose"){
  await execute("INSERT INTO users (id,username,password,name,role) VALUES (1,'fixture','invalid','test','admin')");
  await execute("INSERT INTO hosts (id,name,ip,hostType,agentToken,userId) VALUES (1,'test','127.0.0.1','slave',?,1)",[key]);
  await execute("INSERT INTO forward_rules (id,hostId,name,forwardType,protocol,sourcePort,targetIp,targetPort,userId) VALUES (1,1,'test','gost','tcp',21000,'127.0.0.1',31000,1)");
  await execute("UPDATE forward_rules SET trafficLimit=100000000 WHERE id=1");
 }
 const app=express();
 app.use(express.json());
 app.use((req,res,next)=>{
  req.agentToken=req.headers.authorization.slice(7);
  if(stage==="lose")res.end=()=>{assert.equal(res.statusCode,200);process.exit(71);};
  next();
 });
 (await import("../../server/agentReportRoutes.ts")).registerAgentReportRoutes(app);
 const server=http.createServer(app);
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 const token=(await query("SELECT agentToken FROM hosts WHERE id=1"))[0].agentToken;
 const replay=stage==="replay",n=stage==="next"?2:1;
 const res=await fetch("http://127.0.0.1:"+server.address().port+"/api/agent/traffic",{method:"POST",
  headers:{authorization:"Bearer "+token,"content-type":"application/json"},
  body:JSON.stringify({reportId:"quality-report-"+n,reportProducerId:"quality-producer",stats:[{ruleId:1,bytesIn:875000,bytesOut:200,connections:1}]})});
 const body=await res.json();
 assert.equal(res.status,200);assert.equal(body.success,true);assert.equal(Boolean(body.duplicate),replay);
 const [totals]=await query("SELECT SUM(bytesIn) AS i,SUM(bytesOut) AS o,SUM(connections) AS c FROM traffic_stats WHERE ruleId=1");
 const [quota]=await query("SELECT quotaUsedIn,quotaUsedOut FROM forward_rules WHERE id=1");
 const [reports]=await query("SELECT COUNT(*) AS n,MAX(reportId) AS head FROM agent_traffic_reports");
 for(const row of [totals,quota,reports])for(const k of Object.keys(row)){
  if(k!=="head"){assert.notEqual(row[k],null);row[k]=Number(row[k]);}
 }
 console.log({kind,stage,pid:process.pid,replay,totals,quota,reports});
 assert.deepEqual(totals,{i:n*875000,o:n*200,c:n});
 assert.deepEqual(quota,{quotaUsedIn:n*875000,quotaUsedOut:n*200});
 assert.deepEqual(reports,{n:1,head:"quality-report-"+n});
 server.close();server.closeAllConnections();await db.closeDatabase();process.exit(0);
}
