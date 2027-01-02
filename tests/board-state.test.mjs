import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { readBoardState } from "../src/board/boardState.ts";

test("approval rules have manager-only native registration and permission", () => {
  const build = readFileSync(new URL("../src-tauri/build.rs", import.meta.url), "utf8");
  const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const capability = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/manager.json", import.meta.url), "utf8"));
  assert.ok(build.includes('"set_muse_approval_rules",'));
  assert.ok(lib.includes("      set_muse_approval_rules,"));
  const command = lib.slice(lib.indexOf("async fn set_muse_approval_rules("), lib.indexOf("async fn get_manager_state("));
  assert.ok(command.includes('webview.label() != "manager"'));
  assert.ok(command.includes("sync_muse_web_approval"));
  assert.ok(capability.permissions.includes("allow-set-muse-approval-rules"));
  assert.equal(capability.local, true);
  assert.deepEqual(capability.webviews, ["manager"]);
  assert.equal(capability.remote, undefined);
});

test("compact reads are registered and allowed only for the local manager", () => {
  const source = readFileSync(new URL("../src-tauri/build.rs", import.meta.url), "utf8");
  assert.ok(source.includes('"get_board_state",'));
  const capability = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/manager.json", import.meta.url), "utf8"));
  assert.ok(capability.permissions.includes("allow-get-board-state"));
  assert.equal(capability.local, true);
  assert.deepEqual(capability.webviews, ["manager"]);
  assert.equal(capability.remote, undefined);
});

test("uses the compact snapshot and falls back only for an unsupported core command", async () => {
  const state = { accounts: [], cueDirectChats: [], stateVersion: 8 };
  const calls = [];
  assert.equal(await readBoardState(async command => { calls.push(command); return state; }), state);
  assert.deepEqual(calls, ["get_board_state"]);
  for (const error of ["Command get_board_state not found", "unknown command: get_board_state"]) {
    calls.length = 0;
    assert.equal(await readBoardState(async command => {
      calls.push(command);
      if (command === "get_board_state") throw error;
      return state;
    }), state);
    assert.deepEqual(calls, ["get_board_state", "get_manager_state"]);
  }
  for (const error of [Error("storage unavailable"), "permission denied", "timeout"]) {
    calls.length = 0;
    await assert.rejects(readBoardState(async command => { calls.push(command); throw error; }));
    assert.deepEqual(calls, ["get_board_state"]);
  }
});
