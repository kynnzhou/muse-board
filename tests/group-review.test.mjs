import test from "node:test";
import assert from "node:assert/strict";
import { reviewStatus, currentSummary, reviewSources, reviewRoot, reviewDelivery } from "../src/board/group-review.ts";

const message = (id, uuid, hopDepth = 1, userMsgId = "goal") => ({
  id, role: "assistant", status: "done", hopDepth,
  sender: { providerId: "muse", uuid },
  task: { userMsgId, kind: uuid === "lead" ? "commander_summary" : "commander_worker" },
});

test("review sources are per task and member with latest applicable revision", () => {
  const summary = message("s", "lead", 2);
  const messages = [message("a", "a"), message("b", "b"), message("a2", "a", 2),
    message("c", "c", 2, "other"), message("b3", "b", 3), summary];
  assert.deepEqual(reviewSources(messages, summary).map((m) => m.id), ["a2", "b"]);
  assert.equal(currentSummary(messages, summary), false);
  assert.equal(currentSummary(messages.filter((m) => m.id !== "b3"), summary), true);
});

test("retry is restricted to latest available summary, including pending approval and login", () => {
  const first = message("s1", "lead");
  const retry = message("s2", "lead");
  for (const status of ["sending", "queued", "streaming", "waiting_approval", "needs_auth", "error", "done"]) {
    assert.equal(currentSummary([first, { ...retry, status }], first), false);
  }
  assert.equal(currentSummary([first, retry], retry), true);
  assert.equal(currentSummary([{ ...message("a", "a"), status: "needs_auth" }, first], first), false);
});

test("receipt and acceptance are separate states", () => {
  const m = message("s", "lead");
  for (const [stageLabel, badge, warn] of [
    ["指挥官拒答 · 未验收", "汇总未完成", true], ["待核验 · 格式不完整", "待核验", true],
    ["达到上限 · 待核验", "待核验", true], ["AI 验收通过", "AI 验收通过", false],
  ]) assert.deepEqual(reviewStatus({ ...m, stageLabel }), { badge, warn });
  assert.equal(reviewStatus({ ...m, status: "sending", stageLabel: "AI 验收通过" }), null);
});

test("tool replies preserve the original review state and block concurrent retries", () => {
  const root = { ...message("s", "lead"), stageLabel: "指挥官拒答 · 未验收" };
  const child = { ...message("child", "lead"), task: { kind: "reply", userMsgId: "goal" }, replyToId: "s" };
  const nested = { ...child, id: "nested", replyToId: "child" };
  const messages = [root, child, nested];
  assert.equal(reviewStatus(reviewRoot(messages, nested)).badge, "汇总未完成");
  assert.equal(currentSummary(messages, root), true);
  assert.equal(currentSummary([...messages, { ...nested, id: "wait", status: "waiting_approval" }], root), false);
  const foreign = { ...nested, sender: { providerId: "muse", uuid: "other" } };
  assert.equal(reviewRoot(messages, foreign), foreign);
  const cycle = { ...child, replyToId: "nested" };
  assert.equal(reviewRoot([cycle, nested], nested), nested);
});

test("review delivery follows matching tool replies and ignores other accounts or tasks", () => {
  const root = message("root", "a");
  const child = {
    ...message("child", "a"),
    replyToId: "root",
    task: { kind: "reply", userMsgId: "goal" },
  };
  const nested = { ...child, id: "nested", replyToId: "child" };
  const otherAccount = { ...child, id: "other-account", sender: { providerId: "muse", uuid: "b" } };
  const otherTask = { ...child, id: "other-task", task: { kind: "reply", userMsgId: "other" } };
  const failed = { ...child, id: "failed", status: "error" };
  assert.deepEqual(
    reviewDelivery([root, child, nested, otherAccount, otherTask, failed], root).map((m) => m.id),
    ["root", "child", "nested"],
  );
});
