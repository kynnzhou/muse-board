import { test } from "node:test";
import assert from "node:assert/strict";
import { BoardQueue } from "../src/board/queue.ts";
const flush = () => new Promise((r) => setTimeout(r, 0));
function harness() {
  const accounts = Array.from({ length: 6 }, (_, i) => ({
    providerId: i === 5 ? "other" : "muse",
    uuid: String(i),
    alias: "A" + i,
    authState: "authenticated",
  }));
  const data = { accounts, cueDirectChats: [], stateVersion: 1 };
  const calls = [];
  const update = (id, status) => {
    data.cueDirectChats = data.cueDirectChats.filter(
      (c) => c.accountUuid !== id,
    );
    data.cueDirectChats.push({
      accountUuid: id,
      providerId: "muse",
      messages: [
        { role: "user", content: "prompt" },
        { role: "assistant", status },
      ],
    });
    data.stateVersion++;
  };
  const q = new BoardQueue({
    send: async (id, text) => {
      calls.push([id, text]);
      update(id, "sending");
      return structuredClone(data);
    },
    read: async () => data,
  });
  q.update(data);
  return { data, q, calls, update };
}
test("idle reservation polls do not invalidate every board row", () => {
  const { q } = harness();
  let count = 0;
  q.changed = () => count++;
  q.updateReservations({ running:0, accounts:[] });
  assert.equal(count, 0);
  q.updateReservations({ running:1, accounts:["0"] });
  q.updateReservations({ running:1, accounts:["0"] });
  assert.equal(count, 1);
  q.updateReservations({ running:1, accounts:["1"] });
  assert.equal(count, 2);
  assert.throws(() => q.updateReservations({ running:-1, accounts:[] }));
});

const tasks = {
  0: "one",
  1: "two",
  2: "three",
  3: "four",
  4: "five",
  5: "other",
};
test("five different assignments and no cross-provider dispatch", async () => {
  const { q, calls } = harness();
  q.enqueue(tasks);
  q.enqueue(tasks);
  await flush();
  assert.deepEqual(calls, Object.entries(tasks).slice(0, 5));
  assert.equal(q.rows().filter((r) => r.phase === "running").length, 5);
});
test("review frees a slot but locks the account, resumed work counts without replay", async () => {
  const { q, data, calls, update } = harness();
  q.setLimit(2);
  q.enqueue(tasks);
  await flush();
  assert.equal(calls.length, 2);
  update("0", "waiting_approval");
  q.update(data);
  await flush();
  assert.equal(q.count, 2);
  assert.equal(q.rows()[0].phase, "review");
  assert.deepEqual(q.enqueue({0: "duplicate"}), []);
  assert.deepEqual(calls[2], ["2", "three"]);
  update("0", "streaming");
  q.update(data);
  update("1", "done");
  q.update(data);
  assert.equal(calls.length, 3);
  update("0", "done");
  q.update(data);
  await flush();
  assert.deepEqual(calls[3], ["3", "four"]);
  assert.equal(q.count, 1);
});
test("paused work stays paused through approvals and waits for an explicit resume", async () => {
  const { q, data, calls, update } = harness();
  q.setLimit(1);
  q.enqueue(tasks);
  await flush();
  q.pause(true);
  update("0", "waiting_approval");
  q.update(data);
  assert.equal(calls.length, 1);
  q.pause(false);
  await flush();
  update("1", "waiting_approval");
  q.update(data);
  await flush();
  assert.deepEqual(calls, Object.entries(tasks).slice(0, 3));
  assert.equal(q.count, 2);
});
test("an external review arriving before dispatch protects the account even with unchanged context", () => {
  const { q, data, calls, update } = harness();
  const restored = [];
  q.restore = (id,text) => restored.push([id,text]);
  q.pause(true);
  q.enqueue({0:"keep",1:"next"});
  update("0", "waiting_approval");
  q.update(data);
  q.pause(false);
  assert.deepEqual(restored, [["0", "keep"]]);
  assert.deepEqual(calls, [["1", "next"]]);
});
test("pause, remove, skip logout and ignore empty prompts", async () => {
  const { q, data, calls } = harness();
  q.pause(true);
  q.enqueue({ ...tasks, 4: "  " });
  q.remove("1");
  data.accounts[2].authState = "logged_out";
  q.update(data);
  q.pause(false);
  await flush();
  assert.deepEqual(calls, [
    ["0", "one"],
    ["3", "four"],
  ]);
});
test("offline or deleted accounts never receive queued messages", () => {
  const { q, data, calls } = harness();
  q.pause(true);
  q.enqueue(tasks);
  data.accounts = [];
  q.update(data);
  q.pause(false);
  assert.equal(q.count, 0);
  assert.equal(calls.length, 0);
});
test("older snapshots cannot reopen busy slots", async () => {
  const { q, data, calls } = harness();
  const old = structuredClone(data);
  q.setLimit(1);
  q.enqueue(tasks);
  await flush();
  q.update(old);
  await flush();
  assert.equal(calls.length, 1);
});
test("send failure restores draft, does not retry and does not block next job", async () => {
  const { data } = harness();
  let attempts = 0;
  const q = new BoardQueue({
    send: async () => {
      attempts++;
      throw Error("connection failed");
    },
    read: async () => data,
  });
  const restored = [];
  q.restore = (id, text) => restored.push([id, text]);
  q.update(data);
  q.setLimit(1);
  q.enqueue({ 0: "one", 1: "two" });
  await flush();
  await q.refresh();
  assert.equal(attempts, 2);
  assert.equal(q.rows()[0].phase, "error");
  assert.deepEqual(restored, [
    ["0", "one"],
    ["1", "two"],
  ]);
});
test("failed refresh prevents unverified dispatch", async () => {
  const { data } = harness();
  let calls = 0;
  const q = new BoardQueue({
    send: async () => {
      calls++;
      return data;
    },
    read: async () => {
      throw Error("offline");
    },
  });
  q.update(data);
  await q.refresh();
  q.enqueue(tasks);
  q.pause(false);
  assert.equal(calls, 0);
  assert.ok(q.warning);
});
test("a changed conversation returns the queued task without sending it", async () => {
  const { q, data, calls } = harness();
  const restored = [];
  q.restore = (id, text) => restored.push([id, text]);
  q.pause(true);
  q.enqueue({ 0: "private" });
  data.cueDirectChats.push({
    providerId: "muse",
    accountUuid: "0",
    activeTopicId: "other",
    messages: [],
  });
  q.update(data);
  q.pause(false);
  await flush();
  assert.deepEqual(calls, []);
  assert.deepEqual(restored, [["0", "private"]]);
  assert.equal(q.rows()[0].phase, "error");
});

test("queue keeps original drafts separate and restores them after failures", async () => {
  const { data } = harness();
  const original = "保留用户原文\n\n【Muse Board · 本次任务参考资料】\n原文片段\n【参考资料结束】";
  const outgoing = original + "\n\n【Muse Board · 本次任务参考资料】\n追加资料\n【参考资料结束】";
  const q = new BoardQueue({
    send: async () => {
      throw Error("connection failed");
    },
    read: async () => data,
  });
  const restored = [];
  q.restore = (id, text, saved) => restored.push([id, text, saved]);
  q.update(data);
  q.enqueue({ 0: outgoing }, true, { 0: original });
  await flush();
  assert.equal(q.originalText("0"), undefined);
  assert.deepEqual(restored, [["0", outgoing, original]]);

  q.pause(true);
  q.enqueue({ 0: outgoing }, true, { 0: original });
  assert.equal(q.originalText("0"), original);
  data.cueDirectChats.push({
    providerId: "muse",
    accountUuid: "0",
    activeTopicId: "changed",
    messages: [],
  });
  q.update(data);
  q.pause(false);
  await flush();
  assert.deepEqual(restored.at(-1), ["0", outgoing, original]);
});

test("a cancelled reply leaves its account available for a new job", async () => {
  const { q, update, data, calls } = harness();
  update("0", "cancelled");
  q.update(data);
  assert.equal(q.rows()[0].phase, "cancelled");
  q.enqueue({ 0: "new job" });
  await flush();
  assert.deepEqual(calls, [["0", "new job"]]);
});


import { reviewMessages, reviewPresentation } from "../src/board/review-status.ts";
test("account summaries retain detailed reasons and meaningful uncertainty", () => {
  for (const s of ["standby", "standbyLoaded", "pageConnected", "foregroundIdle", "panelClosed", "waiting"])
    assert.equal(reviewPresentation(s).summary, "待命");
  for (const s of ["retained", "completionUnknown"]) {
    const p = reviewPresentation(s);
    assert.equal(p.summary, "结束未确认");
    assert.equal(p.tone, "");
    assert.match(p.title, /未确认.*页面保留/);
  }
  for (const s of ["manual", "manualPayment", "manualAccount", "manualPermission", "manualUnavailable", "manualStructure", "manualProtected", "choices", "recoveryExhausted", "panelUnavailable"]) {
    const p = reviewPresentation(s, 2);
    assert.equal(p.summary, "需要处理");
    assert.equal(p.tone, "warn");
    assert.match(p.title, /本页已点击 2 次/);
  }
  assert.equal(reviewPresentation("idleStalled").summary, "连接恢复中");
  assert.match(reviewPresentation("holdDraft").title, /保存草稿/);
  for (const s of Object.keys(reviewMessages)) assert.ok(reviewPresentation(s).title.includes(reviewMessages[s]));
  assert.equal(reviewPresentation("new-unknown-code").summary, "需要处理");
  assert.equal(reviewPresentation("new-unknown-code").tone, "warn");
});
