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

test("rate limit falls back over IPv4 and manual location wins across address edits", async t => {
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  const { default: https } = await import("node:https");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-geo-332-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.DATABASE_CONFIG_PATH = path.join(directory,"db.json");
  process.env.SQLITE_PATH = path.join(directory,"test.db");
  const runtime = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const db = await import("./db");
  const geo = await import("./hostGeo");
  const handlers = { rateLimit: true, failBackup: false };
  const requests: string[] = [];
  const mockRequest = (url: URL, options: {family:number}, receive: (response:any) => void) => {
    assert.equal(options.family,4);
    assert.equal(url.protocol,"https:");
    requests.push(url.hostname);
    const sock = Object.assign(new EventEmitter(), {
      end() {
        const code = url.hostname === "ipapi.co" && handlers.rateLimit ? 429 : handlers.failBackup ? 404 : 200;
        const response = Object.assign(Readable.from([Buffer.from(JSON.stringify({
          ip:"151.101.1.69", country:"HK", country_code:"HK", loc:"22.4,114.2", latitude:22.4, longitude:114.2,
          region:"九龙",city:"香港",
        }))]), {statusCode:code});
        receive(response);
      },
    });
    return sock;
  };
  t.mock.method(https,"request",mockRequest);
  t.after(async () => {geo.clearGeoRefreshCache(); await runtime.closeDatabase(); fs.rmSync(directory,{recursive:true,force:true});});
  await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.SQLITE_PATH}});
  await ensureDatabaseSchema();
  await db.setSettings({hostGeoEnabled:"true",geoIpapiEnabled:"true",geoIpinfoEnabled:"true",hostGeoCacheDays:"7"});
  const inventory = JSON.stringify({enabled:true,defaultIndex:0,entries:[{address:"151.101.1.69",label:"专线",enabled:true}]});
  const hostId = await runtime.insertAndGetId("hosts",{name:"IEPL",ip:"10.0.0.8",userId:1,clientEntryAddresses:inventory});
  await geo.refreshHostGeo((await db.getHostById(hostId))!,true);
  assert.deepEqual(requests,["ipapi.co","ipinfo.io"]);
  let host = (await db.getHostById(hostId))!;
  assert.equal(host.geoCity,"香港");
  assert.equal(host.geoProvider,"ipinfo.io");
  assert.equal(geo.hostGeoStatus(host,true),"auto");
  const stale = Math.floor(Date.now()/1000)-8*86400;
  await runtime.executeRaw('UPDATE ip_geo_cache SET "fetchedAt"=? WHERE address=?',[stale,"151.101.1.69"]);
  geo.clearGeoRefreshCache();
  handlers.failBackup = true;
  assert.equal((await geo.lookupAddressGeo("151.101.1.69"))?.geoSource,"cached");
  assert.deepEqual(requests,["ipapi.co","ipinfo.io","ipinfo.io"]);
  await geo.editHostGeo(host,{mode:"manual",country:"CN",city:"广州",region:"广东",latitude:23.13,longitude:113.26});
  await db.updateHost(hostId,{ip:"198.51.100.55"});
  host = (await db.getHostById(hostId))!;
  assert.equal(host.geoCity,"广州");
  assert.equal(geo.hostGeoStatus(host,true),"manual");
  await geo.refreshHostGeo(host,true);
  assert.equal(requests.length,3);
});
