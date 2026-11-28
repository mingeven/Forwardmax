import assert from "node:assert/strict";
import test from "node:test";
import { balancingConfig } from "../../shared/smartBalancing";
import { evaluatePath, isExactTunnel, pathHealth, rankPaths } from "./paths";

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
    balanced: false, relays: [], entries: [1], exits: [2], connectHost: "198.18.0.2", revision: 1,
    probe: { recordedAt: new Date(1000), isTimeout: false, latencyMs: 10 } };
  assert.equal(isExactTunnel(tunnel, config.paths[0]), true);
  assert.equal(isExactTunnel({ ...tunnel, exits: [2, 3] }, config.paths[0]), false);
  assert.deepEqual(pathHealth(tunnel, true, undefined, config, 2000).reasons, ["probe-unavailable"]);
  assert.deepEqual(pathHealth({ ...tunnel, revision: 0 }, true, undefined, config, 2000).reasons, []);
  assert.deepEqual(pathHealth({ ...tunnel, revision: 0 }, true, undefined, config, 182_000).reasons, ["probe-unavailable"]);
  assert.deepEqual(pathHealth({ ...tunnel, revision: 0, probe: { ...tunnel.probe, isTimeout: true } }, true, undefined, config, 2000).reasons,
    ["probe-unreachable"]);
});

test("an explicit TCP recommendation for a dual-protocol rule leaves UDP unsupported", () => {
  const config = balancingConfig.parse({
    groups: [{ id: 1, name: "Entry", role: "entry", members: [{ hostId: 1 }] },
      { id: 2, name: "Exit", role: "exit", members: [{ hostId: 2 }] }],
    paths: [{ id: 8, name: "Path", entryGroupId: 1, exitGroupId: 2, entryHostId: 1, exitHostId: 2,
      tunnelId: 3, exitAddress: "198.18.0.2", protocols: ["tcp", "udp"], targetAllowlist: ["198.18.0.9"] }],
    rules: [{ ruleId: 9, pathIds: [8], recommendProtocol: "tcp" }],
  });
  const rule = { forwardType: "gost", protocol: "both", target: "198.18.0.9", isEnabled: true,
    congestion: null, at: null, tunnelIds: [], observedEntry: null, observedTCPPeers: [], source: null };
  const reasons = (actualProtocol: string, requested?: "tcp" | "udp") =>
    evaluatePath(config.paths[0], { ...rule, protocol: actualProtocol }, config, { hosts: [], tunnels: [] }, 10_000, undefined, requested).reasons;
  assert.ok(reasons("both").includes("udp-reachability-unknown"));
  assert.ok(!reasons("both", config.rules[0].recommendProtocol).includes("udp-reachability-unknown"));
  assert.ok(reasons("udp", "tcp").includes("protocol-incompatible"));
  assert.ok(reasons("both", "udp").includes("udp-reachability-unknown"));
});

test("path ranking excludes inadmissible candidates and honours primary and priority", () => {
  assert.deepEqual(rankPaths([
    { id: 1, backup: false, priority: 0, score: 100, reasons: ["maintenance"] },
    { id: 2, backup: true, priority: 0, score: 100, reasons: [] },
    { id: 3, backup: false, priority: 1, score: 95, reasons: [] },
    { id: 4, backup: false, priority: 0, score: 90, reasons: [] },
  ]).map(path => path.id), [4, 3, 2, 1]);
});
