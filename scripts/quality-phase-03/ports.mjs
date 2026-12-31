// Isolated SQLite and local rules caller, no Agent connection.
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
const dir=mkdtempSync(tmpdir()+"/q3-port-"), path=dir+"/test.db";
Object.assign(process.env,{DATABASE_TYPE:"sqlite",DATABASE_CONFIG_PATH:dir+"/db.json",SQLITE_PATH:path});
const db=await import("../../server/dbRuntime.ts");
try {
 await db.connectDatabase({type:"sqlite",sqlite:{path}});
 await (await import("../../server/dbSchema.ts")).ensureDatabaseSchema();
 const {rulesRouter}=await import("../../server/routers/rules.ts");
 await db.executeRaw("INSERT INTO users(id,username,password,name,role) VALUES(1,'fixture','invalid','test','admin')");
 const entries=["192.0.2.21","192.0.2.22"].map(address=>({address,label:address,enabled:true}));
 for(const id of [1,2]){
  await db.executeRaw("INSERT INTO hosts(id,name,ip,userId,clientEntryAddresses) VALUES(?,?,?,1,?)",
    [id,"test"+id,"192.0.2."+id,JSON.stringify({enabled:true,entries,defaultIndex:0})]);
 }
 const caller=rulesRouter.createCaller({user:{id:1,role:"admin",accountEnabled:true},req:{headers:{}},res:{}});
 for(const [hostId,sourcePort,alias,protocol,blocked] of [[1,21000,0,"tcp",false],[1,21000,1,"tcp",true],[1,21000,1,"udp",true],[1,21001,1,"udp",false],[2,21000,1,"tcp",false]]){
  const clientEntryAddress=entries[alias].address;
  const task=caller.create({name:"test-"+hostId+"-"+sourcePort+"-"+alias+protocol,hostId,sourcePort,clientEntryAddress,targetIp:"203.0.113.1",targetPort:80,forwardType:"gost",protocol});
  let result;
  try {result=(await task).id;}catch(e){result=e.message;}
  console.log(JSON.stringify({hostId,sourcePort,clientEntryAddress,protocol,result}));
  if(blocked)assert.match(result,/端口/);else assert.ok(Number.isInteger(result));
 }
 console.log(await db.queryRaw("SELECT id,hostId,sourcePort,clientEntryAddress,protocol FROM forward_rules ORDER BY id"));
} finally {await db.closeDatabase();rmSync(dir,{recursive:true,force:true});}
