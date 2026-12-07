import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { resolveClientRoute } from "../../../shared/clientRoutes";
import { normalizeSidebarMenuSettings } from "../../../shared/sidebarMenu";
import { helpManual, locateHelp, searchHelp } from "./manual";

test("the ten chapters have unique anchors and searchable Chinese tutorials", () => {
  assert.equal(helpManual.length, 10);
  const ids = helpManual.flatMap(chapter => [chapter.id, ...chapter.topics.map(topic => topic.id)]);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(locateHelp("#agent-offline").topic?.title, "Agent 离线");
  assert.equal(locateHelp("#missing").chapter.id, "getting-started");
  assert.ok(searchHelp("Ａｇｅｎｔ 离线").some(result => result.topic.id === "agent-offline"));
  assert.ok(searchHelp("原生出口组 轮询").some(result => result.topic.id === "native-multi-exit"));
  assert.deepEqual(searchHelp("估计没有这个教程XYZ"), []);
  assert.deepEqual(searchHelp("  "), []);
  assert.ok(searchHelp("Cloudflare Zone ID").some(result => result.chapter.id === "https-proxy"));
  assert.ok(searchHelp("网卡 计费").some(result => result.topic.id === "bandwidth-measurement"));
});

test("help uses the dashboard shell and stays visible for older menu settings", () => {
  const route = resolveClientRoute("/help#agent-offline");
  assert.equal(route?.page, "HelpCenter");
  assert.equal(route?.dashboard, true);
  assert.equal(normalizeSidebarMenuSettings({ settings: false }).help, true);
  assert.equal(normalizeSidebarMenuSettings({ help: false }).help, false);
});

test("published command examples parse without running any operational commands", () => {
  for (const chapter of helpManual) {
    for (const topic of chapter.topics) {
      for (const { label, text } of topic.commands ?? []) {
        if (text.startsWith("{")) {
          assert.doesNotThrow(() => JSON.parse(text), label);
        } else {
          const checked = spawnSync("bash", ["-n"], { input: text, encoding: "utf8" });
          assert.equal(checked.status, 0, `${label}\n${checked.stderr}`);
        }
      }
    }
  }
});
