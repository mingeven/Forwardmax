import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { ensureDatabaseSchema } from "./dbSchema";

test("SQLite monitoring migration preserves the host, rule and existing traffic quota", async () => {
  const sqlite = new Database(":memory:");
  try {
    await ensureDatabaseSchema(sqlite);
    sqlite.exec(`
      ALTER TABLE hosts DROP COLUMN monitoringConfig;
      ALTER TABLE forward_rules DROP COLUMN monitoringBusinessId;
      DROP TABLE monitoring_events;
      DROP TABLE monitoring_businesses;
      INSERT INTO hosts (id, name, ip, userId) VALUES (10, 'Entry', '192.0.2.1', 1);
      INSERT INTO forward_rules (id, hostId, name, sourcePort, targetIp, targetPort, userId, quotaUsedIn)
        VALUES (20, 10, 'Existing rule', 7000, '192.0.2.2', 7001, 1, 4500000);
    `);
    await ensureDatabaseSchema(sqlite);
    assert.deepEqual(sqlite.prepare("SELECT name, monitoringConfig FROM hosts WHERE id = 10").get(), {
      name: "Entry", monitoringConfig: null,
    });
    assert.deepEqual(sqlite.prepare("SELECT hostId, sourcePort, quotaUsedIn, monitoringBusinessId FROM forward_rules WHERE id = 20").get(), {
      hostId: 10, sourcePort: 7000, quotaUsedIn: 4500000, monitoringBusinessId: null,
    });
    sqlite.exec("INSERT INTO monitoring_businesses (code, name) VALUES ('LAB', 'Lab stream')");
    sqlite.exec("INSERT INTO monitoring_events (ruleId, type) VALUES (20, 'live_started')");
    await ensureDatabaseSchema(sqlite);
    assert.deepEqual(sqlite.prepare("SELECT code FROM monitoring_businesses").all(), [{ code: "LAB" }]);
    assert.deepEqual(sqlite.prepare("SELECT ruleId, type FROM monitoring_events").all(), [{ ruleId: 20, type: "live_started" }]);
  } finally {
    sqlite.close();
  }
});
