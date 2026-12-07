import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("persisted IPv4 geolocation cache stays fresh and disabling blocks further lookups", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-geo-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "config.json");
  process.env.SQLITE_PATH = path.join(directory, "panel.db");
  const runtime = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const settings = await import("./repositories/settingsRepository");
  const geo = await import("./hostGeo");
  const resolve = t.mock.method(dns, "lookup", async (address: string) => {
    if (address === "private.example") return [{ address: "10.0.0.1", family: 4 }];
    throw Object.assign(new Error("fixture DNS unavailable"), { code: "ENOTFOUND" });
  });

  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
  try {
    await ensureDatabaseSchema();
    await settings.setSetting("hostGeoEnabled", "true");
    const now = Math.floor(Date.now() / 1000);
    await runtime.insertAndGetId("ip_geo_cache", {
      address: "cached.example", resolvedAddress: "192.0.2.4", geoCountryCode: "HK",
      geoLatitudeMicro: 22_319_600, geoLongitudeMicro: 114_169_400, fetchedAt: now - 60, expiresAt: now + 3600,
    });
    assert.equal((await geo.lookupAddressGeo("cached.example"))?.geoCountryCode, "HK");
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(geo.hostGeoStatus({ id: 1, ipv4: "10.0.0.1" }, true), "private");
    assert.equal(geo.hostGeoStatus({ id: 1, ipv4: "198.51.100.20" }, true), "private");
    assert.equal(geo.hostGeoStatus({ id: 1, ipv4: "198.51.10.20" }, true), "waiting");
    assert.equal(await geo.lookupAddressGeo("unresolved.example"), null);
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(geo.hostGeoStatus({ id: 2, ip: "unresolved.example" }, true), "failed");
    assert.equal(await geo.lookupAddressGeo("private.example"), null);
    assert.equal(geo.hostGeoStatus({ id: 3, ip: "private.example" }, true), "private");
    await settings.setSetting("hostGeoEnabled", "false");
    assert.equal(await geo.lookupAddressGeo("new.example", true), null);
    assert.equal(resolve.mock.callCount(), 2);
    assert.equal(geo.hostGeoStatus({ id: 3, ip: "new.example" }, false), "disabled");
  } finally {
    await runtime.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
