import assert from "node:assert/strict";
import { test } from "node:test";
import { agentExitPolicies, saveExitExecutionConfig, executionSlots, exitExecutionConfig } from "./exitExecution";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitAuthorization, exitExecutionProfile } from "./exitAuthorization";

test("exit execution defaults off and rejects overlapping rule and endpoint ownership", () => {
  assert.equal(exitExecutionConfig.parse({}).mode, "off");
  const group = { tunnelId: 1, entryHostId: 3, deviceGroupId: 4,
    rules: [{ id: 5 }], members: [{ hostId: 6 }, { hostId: 7 }] };
  assert.equal(exitExecutionConfig.parse({ mode: "isolated", tunnels: [group] }).tunnels[0].members[0].state, "drain");
  assert.equal(exitExecutionConfig.safeParse({ mode: "isolated", tunnels: [group, { ...group, tunnelId: 2 }] }).success, false);
  assert.equal(exitExecutionConfig.safeParse({ mode: "isolated", tunnels: [{ ...group, rules: [{ id: 5, lockedHostId: 8 }] }] }).success, false);
});

test("isolated partitions cannot assign the same shared headroom to competing entries", () => {
  const capacity = { limits: { upload: 160, download: 200 }, load: { upload: 25, download: 40 }, fixedReserve: 5, totalLimit: 200 };
  assert.equal(executionSlots(capacity, 25, 12, 2), 1);
  assert.equal(executionSlots({ ...capacity, totalLimit: null }, 25, 12, 2), 3);
  assert.equal(executionSlots({ ...capacity, load: null }, 25, 12, 2), 0);
});

test("resilience stays optional and limits local autonomy and probe timing", () => {
  assert.equal(exitExecutionConfig.parse({}).resilience, undefined);
  assert.equal(exitExecutionConfig.parse({ resilience: {} }).resilience?.autonomySeconds, 75);
  assert.equal(exitExecutionConfig.safeParse({ resilience: { autonomySlots: 5 } }).success, false);
  assert.equal(exitExecutionConfig.safeParse({ resilience: { probeIntervalMs: 500, probeTimeoutMs: 500 } }).success, false);
});

test("production requires explicit authorization and uses only the approved TLS Agent profile", async t => {
  const dir = mkdtempSync(join(tmpdir(), "forwardmax-approval-"));
  const restore = { file: process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE, lab: process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION };
  t.after(() => {
    if (restore.file === undefined) delete process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE;
    else process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE = restore.file;
    if (restore.lab === undefined) delete process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION;
    else process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION = restore.lab;
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION;
  const scope = { tunnelId: 1, entryHostId: 2, deviceGroupId: 4, rules: [{ id: 5, target: "11.77.0.2:443" }],
    exits: [{ hostId: 6, endpoint: "11.77.0.1:8080" }, { hostId: 7, endpoint: "11.77.0.1:8081" }] };
  const intended = { mode: "production", authorizationId: "pilot-17", resilience: {},
    tunnels: [{ ...scope, members: [{ hostId: 6 }, { hostId: 7 }] }] };
  const config = exitExecutionConfig.parse(intended);
  assert.equal(exitExecutionConfig.safeParse({ ...intended, authorizationId: undefined }).success, false);
  assert.equal(exitExecutionConfig.safeParse({ ...intended, resilience: undefined }).success, false);
  assert.equal(exitExecutionConfig.parse({}).mode, "off");
  await assert.rejects(saveExitExecutionConfig(config), /未授权/);
  const grant = { authorizationId: "pilot-17", tunnels: [scope] };
  assert.equal(exitAuthorization.safeParse(grant).success, true);
  for (const target of ["11.77.0.2:0443", "localhost:443", "[::ffff:11.77.0.2]:80", "169.254.169.254:80", "198.51.100.4:443"]) {
    assert.equal(exitAuthorization.safeParse({ ...grant, tunnels: [{ ...scope, rules: [{ id: 5, target }] }] }).success, false, target);
  }
  process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE = join(dir, "approval.json");
  writeFileSync(process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE, JSON.stringify(grant), { mode: 0o600 });
  assert.equal(exitExecutionProfile(), "production");
  assert.equal(agentExitPolicies(2, true, "isolated"), undefined);
  assert.equal(agentExitPolicies(2, false, "production"), undefined);
  await assert.rejects(saveExitExecutionConfig({ ...config, authorizationId: "other-pilot" }), /超出生产授权/);
  await assert.rejects(saveExitExecutionConfig({ ...config, tunnels: [{ ...config.tunnels[0], deviceGroupId: 8 }] }), /超出生产授权/);
  process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION = "1";
  assert.equal(exitExecutionProfile(), null);
  assert.equal(agentExitPolicies(2, true, "production"), undefined);
});
