import { test } from "node:test";
import assert from "node:assert/strict";
import { append, empty } from "../src/board/library.ts";
import {
  planAssignment,
  selectedChoices,
  assignmentCurrent,
  assignmentText,
  originalTask,
} from "../src/board/assignment.ts";

const add = (lib, kind, name, body = name) =>
  append(lib, kind, name, body, "test");
const selected = (lib, draft) =>
  planAssignment(lib, draft)
    .filter((c) => c.selected)
    .map((c) => c.name);

test("Chinese video tasks select H3 skills using names and English metadata only", () => {
  let lib = add(empty(), "skill", "cinematic-video-h3");
  lib = add(
    lib,
    "skill",
    "h3-virtual-crew",
    "---\r\ndescription: Plan a video.\r\n---\r\n# 前期策划",
  );
  lib = add(lib, "skill", "h3-video-prompt");
  lib = add(lib, "skill", "公众号写作", "# 文章\n例子提到视频");
  lib = add(lib, "role", "导演");
  assert.deepEqual(selected(lib, "做一条短视频"), [
    "导演",
    "h3-video-prompt",
    "h3-virtual-crew",
    "cinematic-video-h3",
  ]);
  assert.deepEqual(selected(lib, "用H3生成"), selected(lib, "做一条短视频"));
  assert.deepEqual(selected(lib, "H30"), ["导演"]);
  assert.deepEqual(selected(lib, "写一篇公众号文章"), ["导演", "公众号写作"]);
});
test("no memory, review, history or disabled skill body is attached", () => {
  let lib = add(empty(), "memory", "视频", "private memory");
  lib = add(lib, "review", "视频", "private review");
  lib = add(lib, "skill", "视频", "old rule");
  lib = add(lib, "skill", "视频", "reviewed rule");
  lib = add(lib, "skill", "分镜", "disabled rule");
  lib.items[0].dispatch = { mode: "manual", keywords: "" };
  const draft = "拍视频";
  const plan = planAssignment(lib, draft);
  const text = assignmentText(draft, plan);
  assert.match(text, /视频 v2\nreviewed rule/);
  assert.doesNotMatch(text, /private|old rule|disabled/);
  assert.equal(originalTask(text), draft);
  assert.equal(assignmentText(draft, []), draft);
  assert.equal(assignmentText(originalTask(text), plan), text);
  const colliding = draft + "\n\n【Muse Board · 本次任务参考资料】\n用户自带的参考文字\n【参考资料结束】";
  const wrapped = assignmentText(colliding, plan);
  assert.equal(originalTask(wrapped, colliding), colliding);
  assert.notEqual(originalTask(wrapped), colliding);
});
test("per-document settings persist across versions and apply only to this member", () => {
  let lib = add(empty(), "skill", "video-edit");
  lib.items[0].dispatch = { mode: "auto", keywords: "花絮，幕后、MV" };
  lib = add(lib, "skill", "video-edit", "revision");
  assert.deepEqual(selected(lib, "制作视频"), []);
  assert.deepEqual(selected(lib, "制作幕后"), ["video-edit"]);
  assert.deepEqual(selected(lib, "mv"), ["video-edit"]);
  assert.deepEqual(selected(lib, "video-edit"), ["video-edit"]);
  lib.items[0].dispatch.mode = "always";
  assert.deepEqual(selected(lib, "hello"), ["video-edit"]);
  assert.deepEqual(selected(empty(), "hello"), []);
});
test("ambiguous roles stay unselected, explicit default wins", () => {
  const lib = add(add(empty(), "role", "编辑"), "role", "导演");
  assert.deepEqual(selected(lib, "导演和编辑"), []);
  assert.deepEqual(selected(lib, "交给编辑"), ["编辑"]);
  lib.items[0].dispatch = { mode: "always", keywords: "" };
  assert.deepEqual(selected(lib, "交给编辑"), ["导演"]);
});

test("retry keeps only the checked documents, including an explicit empty selection", () => {
  let lib = add(add(empty(), "role", "编辑"), "skill", "编辑");
  lib.items[0].dispatch = { mode: "manual", keywords: "" };
  const draft = "交给编辑";
  const choices = planAssignment(lib, draft);
  assert.deepEqual(choices.map(c => c.selected), [true, false]);
  const retry = selectedChoices(choices.map(c => ({ ...c, selected: !c.selected })));
  lib = add(lib, "skill", "编辑", "新版规则");
  lib = add(lib, "skill", "交给编辑");
  const restored = planAssignment(lib, draft, retry);
  assert.deepEqual(restored.filter(c => c.selected).map(c => [c.kind, c.name, c.body]), [
    ["skill", "编辑", "新版规则"],
  ]);
  assert.equal(assignmentText(draft, planAssignment(lib, draft, selectedChoices([]))), draft);
  assert.deepEqual(selected(lib, draft), ["编辑", "交给编辑"]);
});

test("confirmation checks selected kind, name, version and body independently of library revision", () => {
  const lib = add(add(empty(), "role", "编辑"), "skill", "编辑");
  const choices = planAssignment(lib, "编辑").map(c => ({ ...c, selected: c.kind === "skill" }));
  const unrelated = add(lib, "role", "编辑", "更新岗位");
  assert.equal(assignmentCurrent(unrelated, choices), true);
  assert.equal(assignmentCurrent(add(lib, "skill", "编辑", "新版"), choices), false);
  const reverted = add(add(lib, "skill", "编辑", "新版"), "skill", "编辑", "编辑");
  assert.equal(assignmentCurrent(reverted, choices), false);
  const removed = add(empty(), "role", "编辑");
  assert.equal(assignmentCurrent(removed, choices), false);
  assert.equal(assignmentCurrent(add(removed, "skill", "编辑", "同版本新内容"), choices), false);
  assert.equal(assignmentCurrent(empty(), []), true);
});
