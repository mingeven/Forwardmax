import assert from "node:assert/strict";
import test from "node:test";
import { activeClientEntries, clientEntryAddressesSchema } from "../shared/clientEntryAddresses";
import { readHostNetworkDiagnostics, recordHostNetworkDiagnostics, requestHostNetworkDiagnostics } from "./hostNetworkDiagnostics";

test("client entry aliases normalize and order one rule's addresses, with untouched legacy hosts", () => {
  const input = { enabled: true, defaultIndex: 2, entries: [
    { label: "电信", address: "192.0.2.10", enabled: true },
    { label: "联通", address: "192.0.2.11", enabled: true },
    { label: "移动", address: "192.0.2.12", enabled: true },
    { label: "域名", address: "IPv4.Entry.Example.", enabled: true },
  ] };
  assert.deepEqual(activeClientEntries(JSON.stringify(input)).map(entry => entry.address),
    ["192.0.2.12", "192.0.2.10", "192.0.2.11", "ipv4.entry.example"]);
  assert.deepEqual(activeClientEntries(null), []);
  assert.deepEqual(activeClientEntries({ ...input, enabled: false }), []);
  for (const address of ["::1", "256.0.0.1", "018.0.0.1", "host.example:3000", "192.0.2.11"]) {
    assert.equal(clientEntryAddressesSchema.safeParse({ ...input, entries: [{ ...input.entries[0], address }, ...input.entries.slice(1)] }).success, false);
  }
});

test("diagnostics are host-bound, bounded, sanitized and unavailable on older Agents", () => {
  assert.equal(requestHostNetworkDiagnostics(1, true).status, "unsupported");
  assert.equal(requestHostNetworkDiagnostics(1, false).status, "offline");
  recordHostNetworkDiagnostics(1, { networkDiagnosticsVersion: 1 });
  assert.equal(requestHostNetworkDiagnostics(1, true).status, "pending");
  const id = recordHostNetworkDiagnostics(1, { networkDiagnosticsVersion: 1 });
  assert.ok(id);
  const fixture = { id, interfaces: [{ name: "ens-fixture", up: false, carrier: "", addresses: [], rpFilter: "" }],
    defaultRoute: null, rules: [], routes: [], listeners: [], rpFilter: "0", publicIPv4: "", truncated: false, token: "not-stored" };
  recordHostNetworkDiagnostics(2, { networkDiagnosticsVersion: 1, networkDiagnostics: fixture });
  assert.equal(readHostNetworkDiagnostics(2, true).status, "idle");
  recordHostNetworkDiagnostics(1, { networkDiagnosticsVersion: 1, networkDiagnostics: { ...fixture, publicIPv4: "::1" } });
  assert.equal(readHostNetworkDiagnostics(1, true).status, "pending");
  recordHostNetworkDiagnostics(1, { networkDiagnosticsVersion: 1, networkDiagnostics: fixture });
  const result = readHostNetworkDiagnostics(1, true);
  assert.equal(result.status, "ready");
  assert.equal(result.report?.interfaces?.[0].up, false);
  assert.equal(result.report?.defaultRoute, null);
  assert.ok(!JSON.stringify(result).includes(fixture.token));
  assert.equal(readHostNetworkDiagnostics(1, false).status, "offline");
  recordHostNetworkDiagnostics(1, {});
  assert.equal(readHostNetworkDiagnostics(1, true).status, "unsupported");
});
