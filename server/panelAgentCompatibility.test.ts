import assert from "node:assert/strict";
import test from "node:test";
import { PANEL_AGENT_COMPATIBILITY } from "../shared/versions";

test("the previous candidate keeps its Agent mapping without becoming a stable rollback target", async t => {
  const previous = PANEL_AGENT_COMPATIBILITY[1];
  assert.deepEqual(previous, {
    panelVersion: "2.3.332", agentVersion: "2.2.232", candidateTag: "v2.3.332-ops-rc.1a7530e1",
  });
  assert.deepEqual(PANEL_AGENT_COMPATIBILITY[2], {
    panelVersion: "2.3.331", agentVersion: "2.2.232", candidateTag: "v2.3.331-port-engines-rc.23cc5339",
  });
  assert.deepEqual(PANEL_AGENT_COMPATIBILITY[3], {
    panelVersion: "2.3.330", agentVersion: "2.2.231", candidateTag: "v2.3.330-stability-rc.cd289cff",
  });
  assert.deepEqual(PANEL_AGENT_COMPATIBILITY[4], {
    panelVersion: "2.3.329",
    agentVersion: "2.2.230",
    candidateTag: "v2.3.329-stability-rc.f643cd0c",
  });
  const { systemRouter, REPO_URL } = await import("./_core/systemRouter");
  const caller = systemRouter.createCaller({
    user: { id: 1, role: "admin" }, req: { headers: {} }, res: {},
  } as Parameters<typeof systemRouter.createCaller>[0]);
  const releaseUrl = `${REPO_URL}/releases/tag/${previous.candidateTag}`;
  let githubAvailable = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!githubAvailable || !url.includes("/releases?")) return new Response(null, { status: 503 });
    return Response.json([{ tag_name: previous.candidateTag, html_url: releaseUrl, prerelease: true }]);
  });
  const online = await caller.rollbackVersions({ force: true });
  assert.equal(online.error, undefined);
  for (const item of PANEL_AGENT_COMPATIBILITY.slice(1, 5)) {
    const row = online.compatibility.find(row => row.panelVersion === item.panelVersion);
    assert.equal(row?.agentVersion, item.agentVersion);
    assert.equal(row?.releaseUrl, `${REPO_URL}/releases/tag/${item.candidateTag}`);
    assert.equal(row?.publishedAt, null);
    assert.ok(!online.panelVersions.some(row => row.panelVersion === item.panelVersion));
    assert.ok(!online.agentVersions.some(row => row.panelVersion === item.panelVersion));
  }
  assert.ok(online.agentVersions.some(row => row.agentVersion === "2.2.229"));
  assert.ok(!online.agentVersions.some(row => row.agentVersion === "2.2.230"));
  assert.ok(!online.panelVersions.some(row => row.panelVersion === "2.3.329"));

  githubAvailable = false;
  const offline = await caller.rollbackVersions({ force: true });
  assert.ok(offline.error);
  assert.equal(offline.compatibility.find(row => row.panelVersion === previous.panelVersion)?.releaseUrl, releaseUrl);
  assert.deepEqual(offline.agentVersions, []);
});
