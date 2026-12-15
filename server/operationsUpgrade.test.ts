import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureDatabaseSchema } from "./dbSchema";

test("a late SQLite error rolls back DDL and leaves the previous setup retryable", async t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  await ensureDatabaseSchema(db);
  db.exec(`
    INSERT INTO users(id,username,password,role) VALUES(1,'owner','fixture','admin');
    INSERT INTO hosts(id,name,ip,userId) VALUES(9,'fixed','192.0.2.17',1);
    INSERT INTO forward_rules(id,hostId,userId,name,sourcePort,targetIp,targetPort)
      VALUES(3,9,1,'kept',9234,'192.0.2.55',8000);
    ALTER TABLE hosts DROP COLUMN geoCity;
    CREATE TRIGGER fail_seed BEFORE INSERT ON system_settings
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;
  `);
  const city = () => db.prepare("SELECT COUNT(*) FROM pragma_table_info('hosts') WHERE name='geoCity'").pluck().get();
  await assert.rejects(ensureDatabaseSchema(db), /simulated write failure/);
  assert.equal(city(), 0);
  assert.equal(db.inTransaction, false);
  db.exec("DROP TRIGGER fail_seed");
  await ensureDatabaseSchema(db);
  db.exec("UPDATE hosts SET geoCity='广州' WHERE id=9");
  await ensureDatabaseSchema(db);
  assert.equal(city(), 1);
  assert.deepEqual(db.prepare("SELECT h.geoCity, r.sourcePort, u.username FROM hosts h JOIN forward_rules r ON r.hostId=h.id JOIN users u ON u.id=r.userId WHERE r.id=3").get(),
    {geoCity: "广州", sourcePort: 9234, username: "owner"});
  assert.equal(db.pragma("integrity_check", {simple: true}), "ok");
});

test("SQLite cannot silently accept a missing column after ALTER TABLE fails", async t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  await ensureDatabaseSchema(db);
  db.exec("ALTER TABLE hosts DROP COLUMN geoCity");
  const original = db.exec.bind(db);
  t.mock.method(db, "exec", (sql: string) => {
    if (/ALTER TABLE "hosts" ADD COLUMN "geoCity"/.test(sql)) throw new Error("SQLITE_FULL");
    return original(sql);
  });
  await assert.rejects(ensureDatabaseSchema(db), /SQLITE_FULL/);
  assert.equal(db.inTransaction, false);
});
