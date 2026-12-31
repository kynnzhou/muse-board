import assert from "node:assert/strict";
import test from "node:test";
import { acceptSettings, changedSettings, invalidSetting, nextSettingsTab } from "../src/settingsDraft.ts";

function settings() {
  const draft = { downloadDirectory: "", uiZoomPercent: 100, translationMuseUuids: [],
    bridgePort: 17865, bridgeMaxSteps: 12, localMcpPortDraft: 19732, gwPortDraft: 19735,
    gwMinIntervalDraft: 0, gwErrorCooldownDraft: 60, cuMaxStepsDraft: 0,
    maxWarmDesktopViews: 10, idleReclaimMins: 30, silentSyncIntervalMins: 15,
    museVideoCooldownHours: 24, museVideoMaxSwitches: 3 };
  acceptSettings(draft);
  return draft;
}

test("settings compare actual pending fields, not live changes or input events", () => {
  const draft = settings();
  Object.assign(draft, { tab: "appearance", language: "en", gwStatus: {}, diagSummary: "live" });
  assert.deepEqual(changedSettings(draft), []);
  draft.downloadDirectory = "/mock";
  assert.deepEqual(changedSettings(draft), ["general"]);
  draft.downloadDirectory = "";
  assert.deepEqual(changedSettings(draft), []);
  draft.uiZoomPercent = 125;
  draft.uiZoomPercent += 5;
  assert.deepEqual(changedSettings(draft), ["general"]);
  draft.uiZoomPercent = 100;
  assert.deepEqual(changedSettings(draft), []);
  draft.translationMuseUuids.push("row-1");
  assert.deepEqual(changedSettings(draft), ["general"]);
  acceptSettings(draft, "general");
  assert.deepEqual(changedSettings(draft), []);
});

test("validate before writing and retain only uncommitted groups for retry", () => {
  const draft = settings();
  const writes = [];
  function save(fail) {
    if (invalidSetting(draft)) return;
    for (const group of changedSettings(draft)) {
      writes.push(group);
      if (group === fail) return;
      acceptSettings(draft, group);
    }
  }
  draft.downloadDirectory = "/mock";
  for (const port of [80, NaN, 1024.5, 65536]) {
    draft.bridgePort = port;
    assert.equal(invalidSetting(draft).id, "modal-bridge-port-input");
    save();
  }
  assert.deepEqual(writes, []);
  draft.bridgePort = 65535;
  save("bridge");
  assert.deepEqual(changedSettings(draft), ["bridge"]);
  save();
  assert.deepEqual(writes, ["general", "bridge", "bridge"]);
  assert.deepEqual(changedSettings(draft), []);
});

test("vertical settings tabs wrap, support Home/End and leave Tab to panel navigation", () => {
  assert.equal(nextSettingsTab("ArrowUp", 0, 9), 8);
  assert.equal(nextSettingsTab("ArrowDown", 8, 9), 0);
  assert.equal(nextSettingsTab("Home", 3, 9), 0);
  assert.equal(nextSettingsTab("End", 3, 9), 8);
  assert.equal(nextSettingsTab("Tab", 3, 9), undefined);
});
