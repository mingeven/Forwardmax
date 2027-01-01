// Keep the normal WAL connection and hold the competing writer in a separate process.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
const dir=mkdtempSync(tmpdir()+"/fm4-lock-"),path=dir+"/test.db";
Object.assign(process.env,{DATABASE_TYPE:"sqlite",DATABASE_CONFIG_PATH:dir+"/config.json",SQLITE_PATH:path});
const db=await import("../../server/dbRuntime.ts");
try {
 await db.connectDatabase({type:"sqlite",sqlite:{path}});
 const conn=db.requireSqlite();
 await db.executeRaw("CREATE TABLE test_lock (x INTEGER PRIMARY KEY,n INTEGER)");
 await db.executeRaw("INSERT INTO test_lock VALUES (1,0)");
 let expected=0;
 for(const transaction of [false,true])for(const [hold,budget] of [[0,5000],[60,5000],[200,5000],[180,45]]){
  conn.pragma("busy_timeout = "+budget);
  const child=spawn(process.execPath,["-e",'const d=require("better-sqlite3")(process.argv[1]);d.exec("BEGIN IMMEDIATE");console.log("ready");setTimeout(()=>{d.exec("ROLLBACK");d.close()},+process.argv[2])',path,String(hold)]);
  const done=once(child,"close");await once(child.stdout,"data");
  let callbacks=0;
  const write=async()=>{callbacks++;await db.executeRaw("UPDATE test_lock SET n=n+1 WHERE x=1");};
  const start=performance.now(),tick=new Promise(resolve=>setImmediate(()=>resolve(performance.now()-start)));
  let error;
  try {if(transaction)await db.withDatabaseTransaction(write);else await write();}
  catch(e){error=e.code;}
  const wait=performance.now()-start;
  console.log(JSON.stringify({transaction,hold,budget,error,callbacks,waitMs:wait,eventLoopMs:await tick}));
  assert.equal((await done)[0],0);
  assert.equal(conn.pragma("busy_timeout",{simple:true}),budget);
  assert.equal(error,budget<hold?"SQLITE_BUSY":undefined);
  if(!error)expected++;
  assert.equal(callbacks,transaction&&error?0:1);
  assert.equal((await db.queryRaw("SELECT n FROM test_lock"))[0].n,expected);
 }
 const baseline=expected;
 await assert.rejects(db.withDatabaseTransaction(async()=>{await db.executeRaw("UPDATE test_lock SET n=n+1");throw Error("abort");}),/abort/);
 assert.equal((await db.queryRaw("SELECT n FROM test_lock"))[0].n,baseline);
 console.log("atomic updates, timeout restoration and rollback verified",baseline);
} finally {await db.closeDatabase();rmSync(dir,{force:true,recursive:true});}
