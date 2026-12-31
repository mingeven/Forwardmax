// Only the CI service containers on the runner may be used here.
import {execFileSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import pg from "pg";
import * as current from "../../server/dbSchema.ts";
import {pathToFileURL} from "node:url";

assert.equal(process.env.GITHUB_ACTIONS,"true");
const sha=["23cc533979b34e03520d973e27650e8aa6a51acd","1a7530e1750c8a41bf6856b858050522e13409c2"];
const kind=process.argv[2],m=kind==="mysql";
assert.ok(["mysql","postgres"].includes(kind));
const cid=process.env.QA_DB_ID;
assert.match(cid,/^[a-f0-9]{12,64}$/);
const dirs=[];
const old=[];
const ident=s=>m?"`"+s+"`":'"'+s+'"';
const opts={host:"127.0.0.1",port:m?3306:5432,user:m?"root":"postgres",password:process.env.QA_DISPOSABLE_PASSWORD};
const pool=database=>m?mysql.createPool({...opts,database}):new pg.Pool({...opts,database});
const query=async(p,q)=>m?(await p.query(q))[0]:(await p.query(q)).rows;
const sql=(cmd,input)=>execFileSync("docker",["exec","-i",cid,...cmd],{input,maxBuffer:32<<20});
const hash=x=>createHash("sha256").update(x).digest("hex");
const tables="users user_host_permissions hosts agent_installations tunnels forward_rules https_proxies host_quota_plans traffic_stats traffic_stat_buckets host_traffic_counters forward_rule_traffic_counters user_traffic_counters host_metrics monitoring_events".split(" ");
const admin=pool(m?"mysql":"postgres");
try{
 for(const rev of sha){
  const dir=mkdtempSync(process.cwd()+"/.qa-schema-");
  dirs.push(dir);
  const input=execFileSync("git",["archive",rev,"server","shared","drizzle"],{maxBuffer:64<<20});
  execFileSync("tar",["-xf","-","-C",dir],{input});
  old.push(await import(pathToFileURL(dir+"/server/dbSchema.ts")));
 }
 for(const [i,source] of old.entries()){
  const label="quality_p3_"+(331+i);
  const dbs=[label,label+"_staged",label+"_recovered"];
  for(const db of dbs)await query(admin,"CREATE DATABASE "+db);
  const [p,staged,rollback]=dbs.map(pool);
  try{
   await source.ensureDatabaseSchema(p);
   const selected=source.getDatabaseTableDefs().filter(t=>tables.includes(t.name));
   assert.equal(selected.length,14+i);
   for(const t of selected){
    for(const id of t.name==="users"?[1,2]:[1]){
     const fields=t.columns.map(c=>{
      if(c.name==="role"&&t.name==="users")return id===1?"'admin'":"'user'";
      if(c.name==="userId")return 2;
      if(c.name==="id")return id;
      if(c.type==="bool")return "TRUE";
      if(["text","varchar","longtext"].includes(c.type))return "'q"+id+"'";
      return c.name.startsWith("bytes")?345678:1;
     });
     await query(p,"INSERT INTO "+ident(t.name)+" ("+t.columns.map(c=>ident(c.name)).join(",")+") VALUES ("+fields.join(",")+")");
    }
   }
   async function fingerprint(db){
    const rows=[];
    for(const t of selected){
     const r=await query(db,"SELECT "+t.columns.map(c=>ident(c.name)).join(",")+" FROM "+ident(t.name));
     rows.push([t.name,r.map(x=>JSON.stringify(x)).sort()]);
    }
    return hash(JSON.stringify(rows));
   }
   const before=await fingerprint(p);
   const dump=sql(m?["sh","-c",'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqldump --single-transaction --no-tablespaces --set-gtid-purged=OFF -uroot '+label]:["pg_dump","-U","postgres","--no-owner",label]);
   function restore(db){
    sql(m?["sh","-c",'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot '+db]:["psql","-v","ON_ERROR_STOP=1","-U","postgres",db],dump);
   }
   restore(dbs[1]);restore(dbs[2]);
   const fn=p.query.bind(p);
   let injected=false;
   p.query=async(...args)=>{
    const r=await fn(...args);
    if(/CREATE TABLE IF NOT EXISTS .*monitoring_protocol_history/i.test(String(args[0]))){injected=true;throw Error("intentional phase03 interruption");}
    return r;
   };
   await assert.rejects(current.ensureDatabaseSchema(p));
   p.query=fn;assert(injected);
   await source.ensureDatabaseSchema(rollback);
   assert.equal(await fingerprint(rollback),before);
   await current.ensureDatabaseSchema(p);
   await current.ensureDatabaseSchema(p);
   if(!i)await old[1].ensureDatabaseSchema(staged);
   await current.ensureDatabaseSchema(staged);
   assert.equal(await fingerprint(p),before);assert.equal(await fingerprint(staged),before);
   const shape=async db=>query(db,"SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema="+(m?"DATABASE()":"'public'")+" ORDER BY table_name,column_name");
   const cols=await shape(p);assert.deepEqual(cols,await shape(staged));
   console.log(JSON.stringify({kind,source:331+i,columns:cols.length,tables:current.getDatabaseTableDefs().length,seedTables:selected.length,oldProjection:before,dumpBytes:dump.length,dumpHash:hash(dump),injected,oldRestored:true,reentry:true,orderedShapeMatch:true}));
  }finally{await Promise.all([p.end(),staged.end(),rollback.end()]);}
 }
}finally{await admin.end();for(const d of dirs)rmSync(d,{recursive:true,force:true});}
