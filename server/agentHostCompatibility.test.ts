import assert from "node:assert/strict";
import { test } from "node:test";
import { agentCompatibilityTarget } from "../shared/hostCompatibility";
import { getAgentHostCompatibility, updateAgentHostCompatibility } from "./agentHostCompatibility";

test("legacy hosts retain OS details while missing compatibility data stays unknown", () => {
  const legacy = getAgentHostCompatibility(1, "Ubuntu 22.04.5 LTS (Jammy Jellyfish)");
  assert.equal(legacy.osId, "ubuntu");
  assert.equal(legacy.osVersion, "22.04");
  assert.equal(legacy.arch, "");
  assert.equal(legacy.kernel, "");
  assert.equal(legacy.reportedAt, null);
  assert.equal(agentCompatibilityTarget(legacy), "unknown");

  const legacyArch = getAgentHostCompatibility(2, "linux/amd64");
  assert.equal(legacyArch.arch, "amd64");
  assert.equal(legacyArch.osVersion, "");
  assert.equal(agentCompatibilityTarget(legacyArch), "unknown");
});

test("the last full heartbeat replaces telemetry and older heartbeat formats preserve it", () => {
  const id = 10;
  const now = 1_000;
  updateAgentHostCompatibility(id, {
    osName: "Debian GNU/Linux 12 (bookworm)",
    osId: "debian",
    osVersion: "12",
    platform: "linux",
    arch: "arm64",
    kernel: "6.1.0-37-arm64",
    gostVersion: "3.2.6-forwardx.2",
    fxpVersion: { invalid: true },
  }, now);
  updateAgentHostCompatibility(id, undefined, now + 2);
  const report = getAgentHostCompatibility(id, "", now + 3);
  assert.equal(report.kernel, "6.1.0-37-arm64");
  assert.equal(report.gostVersion, "3.2.6-forwardx.2");
  assert.equal(report.fxpVersion, "");
  assert.equal(report.reportedAt, now);
  assert.equal(report.stale, false);
  assert.equal(agentCompatibilityTarget(report), "extended");
  assert.equal(getAgentHostCompatibility(id, "", now + 600_001).stale, true);
  assert.equal(agentCompatibilityTarget({ ...report, osId: "ubuntu", osVersion: "20.04" }), "target");
  assert.equal(agentCompatibilityTarget({ ...report, arch: "386" }), "outside");
});
