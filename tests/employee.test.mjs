import { test } from "node:test";
import assert from "node:assert/strict";
import {
  employees,
  swapPreview,
  homeFiles,
  transfers,
  exportTeam,
  importTeam,
  teamPath,
  fileChanges,
  zipData,
  zipBlob,
} from "../src/board/employee.ts";
import { empty, append, findEntry, latest } from "../src/board/library.ts";

test("employee commands send only the reviewed revision and camelCase payload", async (t) => {
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd, args) => {
        assert.equal(cmd, "board_workspace");
        calls.push(args);
      },
    },
  };
  t.after(() => {
    delete globalThis.window;
  });
  const profile = {
    name: "样例",
    handle: "sample",
    avatar: 2,
    description: "测试",
  };
  const v = { id: "e1", revision: 7 };
  const e = {
    ...v,
    ...profile,
    files: { "IDENTITY.md": "old" },
    accountId: "a",
    autoSwap: false,
  };
  await employees.list();
  await employees.create(profile);
  await employees.update(e, { autoSwap: true });
  await employees.swap(e, "b", "clean");
  await employees.swap(e, null, "merge");
  await employees.undo(e);
  await employees.snapshots(e.id);
  await employees.restore(e, "s1");
  await employees.exportZip(e.id);
  await employees.exportZip(e.id, "s1");
  await employees.importZip("UEs=", " ");
  await employees.importZip("UEs=", " 副本 ");
  await employees.remove(e, "样例");
  assert.deepEqual(calls, [
    { action: "employee_list", args: {} },
    { action: "employee_create", args: profile },
    { action: "employee_update", args: { ...v, autoSwap: true } },
    { action: "employee_swap", args: { ...v, accountId: "b", mode: "clean" } },
    { action: "employee_swap", args: { ...v, accountId: null, mode: "merge" } },
    { action: "employee_undo", args: v },
    { action: "employee_snapshots", args: { id: "e1" } },
    { action: "employee_restore", args: { ...v, snapshotId: "s1" } },
    { action: "employee_export", args: { id: "e1" } },
    { action: "employee_export", args: { id: "e1", snapshotId: "s1" } },
    { action: "employee_import", args: { data: "UEs=" } },
    { action: "employee_import", args: { data: "UEs=", name: "副本" } },
    { action: "employee_delete", args: { ...v, confirmName: "样例" } },
  ]);
});

test("team import keeps other files, category boundaries and latest text", () => {
  let lib = empty();
  for (const kind of ["skill", "role", "review", "memory"])
    lib = append(lib, kind, "示例", kind, "test");
  lib = append(lib, "memory", "示例", "新正文\r\n", "edited");
  const files = { "IDENTITY.md": "untouched", "memory/topics/示例.md": "old" };
  const rows = transfers(files, lib, true);
  assert.equal(rows[0].before, "old");
  const next = importTeam(files, rows.slice(0, 1));
  assert.deepEqual(next, { ...files, "memory/topics/示例.md": "新正文\r\n" });
  assert.equal(files["memory/topics/示例.md"], "old");
  const all = importTeam(files, rows);
  assert.equal(all["workspace/custom-skills/示例/SKILL.md"], "skill");
  assert.equal(Object.keys(all).length, 5);
  const exported = exportTeam(
    empty(),
    transfers(all, empty(), false).filter((r) => r.name === "示例"),
    "sample",
  );
  for (const doc of lib.items)
    assert.equal(
      latest(findEntry(exported, doc.kind, doc.name)).body,
      latest(doc).body,
    );
});

test("team export appends local revisions, keeps assignment settings, skips unrelated files", () => {
  const lib = append(empty(), "skill", "draw", "a", "first");
  lib.items[0].dispatch = { mode: "manual", keywords: "" };
  const files = {
    "workspace/custom-skills/draw/SKILL.md": "b",
    "config/home.yaml": "skip",
    "memory/topics/../x.md": "skip",
    "workspace/custom-skills/test/README.md": "skip",
  };
  const rows = transfers(files, lib, false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].before, "a");
  const next = exportTeam(lib, rows, "sample");
  assert.deepEqual(
    next.items[0].versions.map((v) => v.body),
    ["a", "b"],
  );
  assert.deepEqual(next.items[0].dispatch, lib.items[0].dispatch);
  assert.equal(lib.items[0].versions.length, 1);
  assert.throws(() => teamPath("memory", "../x"));
  assert.throws(() =>
    exportTeam(lib, [...rows, { ...rows[0], body: "" }], "sample"),
  );
});

test("snapshot preview covers additions, removals, empty and unchanged files", () => {
  assert.equal(Object.keys(homeFiles).length, 8);
  assert.deepEqual(
    fileChanges({ a: "", c: "x", d: "same" }, { b: "", c: "y", d: "same" }),
    [
      { path: "a", action: "移除" },
      { path: "b", action: "新增" },
      { path: "c", action: "修改" },
    ],
  );
});

test("ZIP transport preserves binary and chunk boundaries", async () => {
  const bytes = Uint8Array.from({ length: 250001 }, (_, i) => i % 256);
  const data = zipData(bytes);
  assert.equal(data, Buffer.from(bytes).toString("base64"));
  assert.deepEqual(new Uint8Array(await zipBlob(data).arrayBuffer()), bytes);
});
test("swap preview uses the employee's latest target snapshot and never overwrites or merges config", () => {
  const e = {
    id: "x",
    accountId: "a",
    files: { "SOUL.md": "keep", "USER.md": "same" },
  };
  const snapshot = (id, accountId, revision, files) => ({
    employee: { id, accountId, revision, files },
  });
  const history = [
    snapshot("x", "b", 1, { "AGENTS.md": "stale" }),
    snapshot("y", "b", 6, { "TOOLS.md": "other" }),
    snapshot("x", "a", 7, { "MEMORY.md": "wrong account" }),
    snapshot("x", "b", 4, {
      "SOUL.md": "different",
      "USER.md": "same",
      "HEARTBEAT.md": "missing",
      "config/home.yaml": "skip",
    }),
  ];
  const { previous, changes } = swapPreview(e, history, "b", "merge");
  assert.equal(previous.revision, 4);
  assert.deepEqual(changes, [
    { path: "SOUL.md", body: "different", action: "保留当前内容" },
    { path: "HEARTBEAT.md", body: "missing", action: "补入" },
  ]);
  assert.equal(
    swapPreview(e, history, "b", "clean").changes[1].action,
    "不补入",
  );
  assert.deepEqual(swapPreview(e, history, null, "merge").changes, []);
  assert.deepEqual(swapPreview(e, history, "c", "merge").changes, []);
});

test("home documents round-trip through team roles and global memory without settings", () => {
  const files = Object.fromEntries(
    Object.keys(homeFiles).map((path) => [path, "content of " + path]),
  );
  const team = exportTeam(
    empty(),
    transfers({ ...files, "config/home.yaml": "skip" }, empty(), false),
    "sample",
  );
  assert.equal(team.items.length, 8);
  assert.ok(findEntry(team, "role", "IDENTITY"));
  assert.ok(findEntry(team, "memory", "MEMORY"));
  assert.deepEqual(importTeam({}, transfers({}, team, true)), files);
});
