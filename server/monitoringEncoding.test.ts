import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { decodeMonitoringPayload } from "./monitoringEncoding";

test("monitoring gzip preserves samples and bounds compressed and expanded input", () => {
  const sample = { tick: 1000, rules: [{ id: 1, rx: 262144 }] };
  const gzip = (value: unknown) => gzipSync(JSON.stringify(value)).toString("base64");
  assert.deepEqual(decodeMonitoringPayload({ monitoringGzip: gzip(sample) }), sample);
  assert.equal(decodeMonitoringPayload({ monitoringSample: sample, monitoringGzip: "bad!" }), sample);
  assert.equal(decodeMonitoringPayload({ monitoringGzip: "!".repeat(24) }), undefined);
  assert.equal(decodeMonitoringPayload({ monitoringGzip: "A".repeat(128 * 1024 + 4) }), undefined);
  assert.equal(decodeMonitoringPayload({ monitoringGzip: gzip("A".repeat(256 * 1024)) }), undefined);
});
