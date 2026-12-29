import { test } from "node:test";
import assert from "node:assert/strict";
import { BoardQueue, readDrafts } from "../src/board/queue.ts";
import { defaultPolicy, pendingTopics, quotaBlocked, quotaLabel } from "../src/board/taskScheduler.ts";

function harness() {
  const calls = [], restored = [];
  const state = { accounts: ["a", "b", "c"].map(uuid => ({ providerId: "muse", uuid, authState: "authenticated" })), cueDirectChats: [] };
  const q = new BoardQueue({
    send: async (...args) => { calls.push(args); return new Promise(() => {}); },
    read: async () => state,
  });
  q.restore = (...args) => restored.push(args);
  q.update(state);
  return { q, state, calls, restored };
}

const message = (id, status) => ({ role: "assistant", id, status, content: id, media: [{ name: id + ".png" }] });
const chat = () => ({ providerId: "muse", accountUuid: "a", activeTopicId: "B", threadUrl: "muse://session/B",
  messages: [message("b", "done")], archivedTopics: [{ id: "A", threadUrl: "muse://session/A",
    messages: [{ ...message("a", "waiting_approval"), pendingApproval: { approvalId: "only-A" } }] }] });

test("a missing workspace reply preserves reservations and pauses dispatch", async () => {
  const { q } = harness();
  q.updateReservations({ accounts: ["b"], running: 1 });
  assert.throws(() => q.updateReservations(null));
  assert.deepEqual(q.reservations.accounts, ["b"]);
  await assert.rejects(q.configure(async () => null));
  assert.equal(q.stopped, true);
  assert.equal(q.rows().length, 3);
});

test("active replies, files and archived approvals keep their topic, even after a switch", () => {
  const { q, state } = harness();
  const c = chat();
  state.cueDirectChats.push(c);
  q.update(state);
  const row = q.rows()[0];
  assert.equal(row.message.content, "b");
  assert.equal(row.message.media[0].name, "b.png");
  assert.equal(row.message.pendingApproval, undefined);
  assert.equal(row.topics[0].topicId, "A");
  assert.equal(row.topics[0].message.pendingApproval.approvalId, "only-A");
  assert.deepEqual(q.enqueue({ a: "same account" }), []);
  const switched = { ...c, activeTopicId: "A", messages: c.archivedTopics[0].messages,
    archivedTopics: [{ id: "B", messages: c.messages }] };
  assert.equal(pendingTopics(switched)[0].archived, false);
});

test("an archived stream counts globally, an approval releases its slot but keeps the account reserved", () => {
  const { q, state, calls } = harness();
  const c = chat();
  const old = c.archivedTopics[0].messages[0];
  old.status = "streaming";
  state.cueDirectChats.push(c);
  q.setLimit(1);
  q.update(state);
  q.enqueue({ a: "blocked", b: "allowed" });
  assert.deepEqual(calls, []);
  old.status = "waiting_approval";
  q.update(state);
  assert.deepEqual(calls.map(c => c[0]), ["b"]);
});

for (const mode of ["now", "afterCurrent", "paused"]) {
  test(mode + " blocks queued and new work until resume, while other accounts proceed", async () => {
    const { q, calls } = harness();
    q.pause(true);
    q.enqueue({ a: "one", b: "two" });
    await q.configure(async p => ({ ...p, paused: false, modes: { a: mode, c: mode } }));
    assert.deepEqual(q.enqueue({ c: "blocked" }), []);
    assert.deepEqual(calls.map(c => c[0]), ["b"]);
    assert.deepEqual(q.order, ["a"]);
    await q.configure(async () => defaultPolicy());
    assert.deepEqual(calls.map(c => c[0]), ["b", "a"]);
  });
}

test("a pending or lost policy update cannot dispatch through a concurrent refresh", async () => {
  const { q, calls, state } = harness();
  let reject;
  const save = q.configure(() => new Promise((_, fail) => { reject = fail; }));
  q.enqueue({ a: "not yet" });
  q.update(state);
  assert.deepEqual(calls, []);
  reject(Error("offline"));
  await assert.rejects(save, /offline/);
  assert.equal(q.stopped, true);
  assert.deepEqual(calls, []);
});

test("priority is stable, reassignment only restores the original for a fresh review", () => {
  const { q, calls, restored } = harness();
  q.pause(true);
  q.enqueue({ a: "one + private", b: "two" }, true, { a: "one", b: "two" });
  q.prioritize("b");
  assert.deepEqual(q.order, ["b", "a"]);
  assert.equal(q.reassign("a", "b"), false);
  assert.equal(q.reassign("a", "c"), true);
  assert.deepEqual(restored, [["c", "one", "one"]]);
  q.enqueue({ a: "team" }, false);
  assert.equal(q.reassign("a", "c"), false);
  q.pause(false);
  assert.deepEqual(calls.map(c => c.slice(0, 2)), [["b", "two"], ["a", "team"]]);
  assert.equal(q.reassign("a", "c"), false);
});

test("lost eligibility and proxy failure hold work without bypass or account substitution", async () => {
  const { q, calls, state } = harness();
  q.pause(true);
  q.enqueue({ a: "one", b: "two", c: "three" });
  state.accounts[0].quotaPercent = 0;
  await q.configure(async p => ({ ...p, paused: false, proxyFailures: ["b"] }));
  assert.deepEqual(calls.map(c => c[0]), ["c"]);
  state.accounts[0].quotaPercent = 25;
  q.update(state);
  assert.deepEqual(calls.map(c => c[0]), ["c", "a"]);
  assert.deepEqual(q.order, ["b"]);
});

test("unknown quota, top-up balance and independent caps are distinct", () => {
  assert.equal(quotaLabel({}), "额度未知");
  assert.equal(quotaBlocked({}), false);
  const quotaDetail = { planUsedPercent: 100, extraLabel: "额外额度", extraUsedPercent: 45 };
  assert.equal(quotaBlocked({ quotaPercent: 0, quotaDetail }), false);
  assert.equal(quotaBlocked({ quotaDetail: { ...quotaDetail, extraUsedPercent: 100 } }), true);
  assert.equal(quotaBlocked({ quotaDetail: { ...quotaDetail, extraLabel: "weekly" } }), true);
  assert.equal(quotaBlocked({ quotaPercent: 65, videoQuotaCooldownUntilMs: Date.now() + 50000 }), false);
});

test("independent reservations survive direct snapshot updates and release slots on approval", () => {
  const { q, state, calls } = harness();
  q.setLimit(1);
  q.updateReservations({ accounts: ["a"], running: 1 });
  assert.deepEqual(q.enqueue({ a: "blocked", b: "queued" }), ["b"]);
  q.update(state);
  assert.deepEqual(calls, []);
  q.updateReservations({ accounts: ["a"], running: 0 });
  assert.deepEqual(calls.map(c => c[0]), ["b"]);
  assert.deepEqual(q.enqueue({ a: "blocked" }), []);
});

test("a missing account cannot release an in-flight dispatch slot", () => {
  const { q, state, calls } = harness();
  q.setLimit(1);
  q.enqueue({ a: "in flight", b: "waiting" });
  q.update({ ...state, accounts: state.accounts.slice(1) });
  assert.deepEqual(calls.map(c => c[0]), ["a"]);
  assert.deepEqual(q.order, ["b"]);
});

test("a removed account's queued draft stays with its original owner", () => {
  const { q, state, calls, restored } = harness();
  q.pause(true);
  q.enqueue({ a: "one + private" }, true, { a: "one" });
  q.enqueue({ b: "team" }, false);
  q.update({ ...state, accounts: state.accounts.slice(2) });
  q.update(state);
  q.pause(false);
  assert.deepEqual(restored, [["a", "one + private", "one"]]);
  assert.deepEqual(calls, []);
});

test("restart restores only unsent original drafts and never starts work", () => {
  const memory = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => memory.get(key), setItem: (key, value) => memory.set(key, value),
  }});
  try {
    const { q } = harness();
    q.setLimit(1);
    q.enqueue({ a: "in flight", b: "two + private" }, true, { a: "one", b: "two" });
    q.enqueue({ c: "team request" }, false);
    q.saveDrafts({});
    assert.deepEqual(readDrafts(), { b: "two" });
    const restarted = harness();
    assert.equal(restarted.q.count, 0);
    assert.deepEqual(restarted.calls, []);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});

 test("quota labels agree with used meters and preserve extra balance", () => {
  assert.equal(quotaLabel({quotaPercent: 76}), "已用 24%");
  assert.equal(quotaLabel({quotaPercent: null, quotaText: "无限额度"}), "无限额度");
  assert.equal(quotaLabel({quotaDetail: {planUsedPercent: 18, planValue: "已用 6%", extraLabel: "额外额度", extraValue: "剩余 310 亿个词元"}}), "已用 18% · 额外额度 剩余 310 亿个词元");
  assert.equal(quotaLabel({quotaPercent: 76, quotaDetail: {planUsedPercent: null, planValue: "无限额度"}}), "无限额度");
});
