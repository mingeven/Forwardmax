import assert from "node:assert/strict";
import test from "node:test";
import { balancingConfig } from "../../shared/smartBalancing";
import { isExactTunnel, pathHealth, rankPaths } from "./paths";
import type { BalancingTelemetry } from "./telemetry";

test("enforces explicit group membership, IPv4 and shadow/off only", () => {
  const group = { id: 1, name: "Entry", role: "entry", members: [{ hostId: 1 }] };
  const exit = { ...group, id: 2, role: "exit", members: [{ hostId: 2 }] };
  const path = { id: 8, name: "Path", entryGroupId: 1, exitGroupId: 2, entryHostId: 1, exitHostId: 2,
    tunnelId: 3, exitAddress: "198.18.0.2", protocols: ["tcp"], targetAllowlist: ["198.18.0.9"] };
  const config = balancingConfig.parse({ mode: "shadow", groups: [group, exit], paths: [path] });
  assert.equal(balancingConfig.safeParse({ ...config, mode: "auto" }).success, false);
  assert.equal(balancingConfig.safeParse({ ...config, paths: [{ ...path, exitAddress: "::1" }] }).success, false);
  assert.equal(balancingConfig.safeParse({ ...config, paths: [{ ...path, exitHostId: 3 }] }).success, false);
  const tunnel = { id: 3, enabled: true, mode: "forwardx", forwardxVersion: "v1", connectionDirection: "forward",
    balanced: false, relays: [], entries: [1], exits: [2], connectHost: "198.18.0.2", updatedAt: 1,
    probe: { recordedAt: new Date(1000), isTimeout: false, latencyMs: 10 } } as BalancingTelemetry["tunnels"][number];
  assert.equal(isExactTunnel(tunnel, config.paths[0]), true);
  assert.equal(isExactTunnel({ ...tunnel, exits: [2, 3] }, config.paths[0]), false);
  assert.deepEqual(pathHealth(tunnel, true, undefined, config, 2000).reasons, ["probe-unavailable"]);
  assert.deepEqual(pathHealth({ ...tunnel, updatedAt: 0 }, true, undefined, config, 2000).reasons, []);
});

test("path ranking excludes inadmissible candidates and honours primary and priority", () => {
  assert.deepEqual(rankPaths([
    { id: 1, backup: false, priority: 0, score: 100, reasons: ["maintenance"] },
    { id: 2, backup: true, priority: 0, score: 100, reasons: [] },
    { id: 3, backup: false, priority: 1, score: 95, reasons: [] },
    { id: 4, backup: false, priority: 0, score: 90, reasons: [] },
  ]).map(path => path.id), [4, 3, 2, 1]);
});
