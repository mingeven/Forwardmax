// Run from the repository root using node --import tsx. Synthetic SQLite only.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

const root = process.cwd();
const read = file => import(pathToFileURL(file));
const current = await read(join(root, "server/dbSchema.ts"));
const dirs = [];
try {
  const old = [];
  for (const rev of ["23cc533979b34e03520d973e27650e8aa6a51acd", "1a7530e1750c8a41bf6856b858050522e13409c2"]) {
    const dir = mkdtempSync(join(root, ".quality-schema-"));
    dirs.push(dir);
    const bytes = execFileSync("git", ["archive", rev, "server", "shared", "drizzle"], { maxBuffer: 64 << 20 });
    execFileSync("tar", ["-x", "-C", dir], { input: bytes });
    old.push(await read(join(dir, "server/dbSchema.ts")));
  }
  const tableNames = ["users","user_host_permissions","hosts","agent_installations","tunnels","forward_rules","https_proxies","host_quota_plans","traffic_stats","traffic_stat_buckets","host_traffic_counters","forward_rule_traffic_counters","user_traffic_counters","host_metrics","monitoring_events","monitoring_protocol_history"];
  const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  for (const [i, source] of old.entries()) {
    const sql = new Database(":memory:");
    await source.ensureDatabaseSchema(sql);
    const info = name => sql.prepare('pragma table_info("'+name+'")').all();
    const tables = tableNames.filter(name => info(name).length);
    const columns = tables.map(name => info(name).map(c=>'"'+c.name+'"').join(","));
    for (const name of tables) {
      for (const id of name==="users"?[1,2]:[1]) {
        const data = info(name).map(c => {
          if(c.name==="role" && name==="users") return id===1?"admin":"user";
          if(c.name==="userId") return 2;
          if(c.name==="id" || c.name.endsWith("Id") && c.type==="INTEGER") return id;
          if(c.type==="TEXT") return "synthetic-"+id;
          if(c.name.startsWith("bytes")) return 1234567890;
          return 1;
        });
        sql.prepare('INSERT INTO "' + name + '" VALUES (' + data.map(()=>"?").join(",") + ')').run(...data);
      }
    }
    const dataHash = () => digest(tables.map((n,j)=>sql.prepare('SELECT '+columns[j]+' FROM "'+n+'" ORDER BY rowid').all()));
    const schema = () => sql.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const before = dataHash(), original=schema();
    const saved = sql.serialize();
    // Inject an exception after several DDL operations; the transaction must leave all rows and schema intact.
    const exec = sql.exec;
    let mutated=false;
    sql.exec = function(statement) {
      const result = exec.call(this, statement);
      if (/CREATE TABLE IF NOT EXISTS .*monitoring_protocol_history/i.test(statement)) {
        mutated=true;
        throw new Error("probe-ddl-interruption");
      }
      return result;
    };
    await assert.rejects(current.ensureDatabaseSchema(sql),/probe-ddl-interruption/);
    sql.exec = exec;
    assert.ok(mutated);
    assert.deepEqual(schema(),original);
    assert.equal(dataHash(),before);
    await current.ensureDatabaseSchema(sql);
    const after=schema();
    assert.equal(dataHash(),before);
    await current.ensureDatabaseSchema(sql);
    assert.deepEqual(schema(),after);
    assert.equal(dataHash(),before);
    assert.equal(sql.pragma("integrity_check",{simple:true}),"ok");
    const reverted=new Database(saved);
    await source.ensureDatabaseSchema(reverted);
    assert.deepEqual(reverted.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all(),original);
    assert.equal(digest(tables.map((n,j)=>reverted.prepare('SELECT '+columns[j]+' FROM "'+n+'" ORDER BY rowid').all())),before);
    if (!i) {
      const staged=new Database(saved);
      await old[1].ensureDatabaseSchema(staged);
      await current.ensureDatabaseSchema(staged);
      for (const t of after) {
        const shape=con=>con.prepare('pragma table_info("'+t.name+'")').all().sort((a,b)=>a.name.localeCompare(b.name)).map(({cid,...rest})=>rest);
        assert.deepEqual(shape(staged),shape(sql));
      }
      staged.close();
    }
    console.log(JSON.stringify({source:331+i,seeded:tables,originalTables:original.length,targetTables:after.length,added:after.filter(t=>!original.some(o=>o.name===t.name)).map(t=>t.name),matchingProjection:before,ddlRollback:true,idempotent:true,snapshotRestored:true,stagedSchemaMatch:i?null:true}));
    sql.close(); reverted.close();
  }
} finally {
  for (const dir of dirs) rmSync(dir,{recursive:true,force:true});
}
