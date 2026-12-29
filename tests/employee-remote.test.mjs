import { test } from "node:test";
import assert from "node:assert/strict";
import { employees, profileChanges, swapPreview } from "../src/board/employee.ts";

const version = { id: "e", revision: 7 };
const asset = "workspace/custom-skills/demo/logo.png";
const row = { ...version, accountId: "a", files: { "SOUL.md": "draft" }, binaryFiles: { [asset]: "AQ==" } };

test("remote commands use only the reviewed revision, selection and preview token", async (t) => {
  const calls = [];
  const status = { pending: true, canUndo: true, accountId: "b", error: "interrupted" };
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, payload) => {
    assert.equal(command, "board_workspace");
    calls.push(payload);
    if (payload.action === "employee_remote_status") return status;
    if (payload.action === "employee_remote_preview") return { token: "reviewed", changes: [] };
    return row;
  } } };
  t.after(() => { delete globalThis.window; });
  const options = { accountId: "b", mode: "clean", operation: "swap" };
  const prefs = { swapMode: "clean", syncEnabled: true, autoSwap: true, autoTargets: ["b"] };
  const preview = await employees.remotePreview(row, options);
  assert.equal(await employees.remoteApply(row, options, preview.token), row);
  assert.equal(await employees.remoteStatus(row), status);
  assert.equal(await employees.remoteRetry(row), row);
  assert.equal(await employees.remoteUndo(row), row);
  await employees.update(row, prefs);
  assert.deepEqual(calls, [
    { action: "employee_remote_preview", args: { ...version, ...options } },
    { action: "employee_remote_apply", args: { ...version, ...options, token: "reviewed" } },
    { action: "employee_remote_status", args: version },
    { action: "employee_remote_retry", args: version },
    { action: "employee_remote_undo", args: version },
    { action: "employee_update", args: { ...version, ...prefs } },
  ]);
});

test("profile comparisons count binary changes and never show base64 as file text", () => {
  const other = { ...row, accountId: "b", binaryFiles: { [asset]: "Ag==", [asset + "2"]: "Aw==" } };
  assert.deepEqual(profileChanges(row, other), [
    { path: asset, action: "修改" }, { path: asset + "2", action: "新增" },
  ]);
  assert.deepEqual(profileChanges(other, row).at(-1), { path: asset + "2", action: "移除" });
  const { changes } = swapPreview(row, [{ employee: other }], "b", "merge");
  assert.deepEqual(changes.map(c => c.action), ["保留当前内容", "补入"]);
  assert.ok(changes.every(c => c.body === undefined));
  assert.deepEqual(profileChanges(row, { ...row, files: { ...row.files, [asset]: "AQ==" }, binaryFiles: {} }),
    [{ path: asset, action: "修改" }]);
});
