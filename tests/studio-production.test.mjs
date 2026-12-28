import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRow, parseRows } from "../src/board/studioImport.ts";
import { exportBatch, makeBatch, restoreQueue, StudioQueue } from "../src/board/studioQueue.ts";

const input = (line, kind = "image", referenceIds = []) => ({ line, kind, referenceIds, repeat: 1, prompt: "shot " + line });
const result = (args, id, durationMs) => ({ ...args, id, status: "done", studioProtocol: true,
  assetIds: ["asset-" + id], result: { media: [{ kind: args.kind, durationMs }] } });
function queueFor(batch, handler) {
  const calls = [];
  let snapshot = "";
  const call = async (action, args) => { calls.push([action, args]); return handler(action, args); };
  const save = rows => { snapshot = JSON.stringify(rows); };
  let q = new StudioQueue([], call, save);
  q.add(batch);
  return { calls, get q() { return q; }, get batch() { return q.batches[0]; },
    restart() { q = new StudioQueue(restoreQueue(snapshot), call, save); }, tick: () => q.tick(["a"]) };
}

test("submitted failures and unfinished downloads cannot be regenerated or marked delivered", async () => {
  for (const [patch, expected] of [
    [{ status: "failed", studioNode: "sent" }, "needs_review"],
    [{ status: "failed", failureStage: "submitted" }, "needs_review"],
    [{ status: "done", downloadPending: [1] }, "download_pending"],
  ]) {
    const f = queueFor(makeBatch([input(1)], "", ["a"]), (_, args) => ({ ...result(args, "t"), ...patch }));
    await f.tick(); f.restart();
    assert.equal(f.batch.jobs[0].status, expected);
    f.q.retry(f.batch.id); await f.tick();
    assert.equal(f.calls.length, 1);
  }
});

test("restored submitted failures cannot be retried from a saved queue", async () => {
  const batch = makeBatch([input(1)], "", ["a"]);
  Object.assign(batch.jobs[0], { taskId: "sent", submitted: true, status: "failed" });
  const f = queueFor(batch, () => assert.fail("unexpected dispatch"));
  f.restart(); f.q.retry(batch.id); await f.tick();
  assert.equal(f.batch.jobs[0].status, "needs_review");
  assert.equal(f.calls.length, 0);
});

test("Studio waits for global dispatch capacity without consuming an attempt", async () => {
  const reasons = ["工作台已暂停派发", "已达到工作台并发上限"];
  const f = queueFor(makeBatch([input(1)], "demo", ["a"]), (_, args) => {
    if (reasons.length) throw Error("提交前失败 · " + reasons.shift());
    return result(args, "delivered");
  });
  const requestId = f.batch.jobs[0].requestId;
  for (let i = 0; i < 2; i++) {
    await f.tick();
    assert.equal(f.batch.jobs[0].status, "queued");
    assert.equal(f.batch.paused, false);
  }
  await f.tick();
  assert.equal(f.batch.jobs[0].status, "done");
  assert.ok(f.calls.every(([, args]) => args.requestId === requestId));
});

test("four Studio inputs retain reference IDs and never infer delivery from text", async () => {
  const rows = [input(1), input(2, "image", ["ref"]), input(3, "video"), input(4, "video", ["ref"])];
  const f = queueFor(makeBatch(rows, "demo", ["a"]), (_, args) => args.prompt === "shot 4"
    ? { ...args, id: "text", status: "done", result: { content: "finished" } } : result(args, args.prompt));
  for (const row of rows) await f.tick();
  assert.deepEqual(f.calls.map(([, a]) => [a.kind, a.referenceIds]), rows.map(r => [r.kind, r.referenceIds]));
  assert.deepEqual(f.batch.jobs.map(j => j.status), ["done", "done", "done", "needs_review"]);
  f.q.retry(f.batch.id);
  await f.tick();
  assert.equal(f.calls.length, 4);
});

test("only download pending files after restart, including duplicate clicks and a failed fetch", async () => {
  let task, attempts = 0;
  const f = queueFor(makeBatch([input(1)], "", ["a"]), (action, args) => {
    if (action === "studio_create") return task = { ...args, id: "t", studioProtocol: true,
      status: "needs_review", downloadPending: [1], result: { error: "missing" } };
    assert.equal(action, "studio_redownload");
    assert.deepEqual(args, { id: "t" });
    if (++attempts === 1) throw Error("offline");
    return { ...result(task, "t"), downloadPending: [], assetIds: ["original", "recovered"] };
  });
  await f.tick();
  f.restart();
  const b = f.batch, j = b.jobs[0];
  assert.equal(j.status, "download_pending");
  f.q.retry(b.id);
  await f.tick();
  await assert.rejects(f.q.recover(b, j), /offline/);
  await Promise.all([f.q.recover(b, j), f.q.recover(b, j)]);
  await f.q.recover(b, j);
  assert.deepEqual(f.calls.map(([a]) => a), ["studio_create", "studio_redownload", "studio_redownload"]);
  assert.equal(f.batch.jobs[0].requestId, j.requestId);
  assert.deepEqual(f.batch.jobs[0].assetIds, ["original", "recovered"]);
});

for (const [file, text, first] of [["a.txt", "one\ntwo\nthree", 1], ["a.csv", "prompt,kind\none,image\ntwo,video\nthree,image", 2]]) {
  test(file + " retries only pre-submit failures and keeps row, copy and attempt history", async () => {
    const rows = parseRows(text, "image", "1", file).map(r => checkRow(r, []));
    let n = 0;
    const f = queueFor(makeBatch(rows, "test", ["a"]), (_, args) => {
      if (++n === 2) throw Error("提交前失败 · 参考图不可用");
      return result(args, String(n));
    });
    await f.tick(); await f.tick(); await f.tick();
    const original = f.batch.jobs[1].requestId;
    f.restart();
    f.q.retry(f.batch.id);
    await f.tick();
    assert.deepEqual(f.batch.jobs.map(j => [j.line, j.copy, j.taskId]), [[first, 1, "1"], [first + 1, 1, "4"], [first + 2, 1, "3"]]);
    assert.notEqual(f.batch.jobs[1].requestId, original);
    assert.ok(exportBatch(f.batch).includes(original));
  });
}

test("approval is explicit and post-submit uncertainty cannot enter the retry batch", async () => {
  let task;
  const f = queueFor(makeBatch([input(1)], "", ["a"]), (action, args) => {
    if (action === "studio_create") return task = { ...args, id: "t", studioProtocol: true, studioNode: "n",
      status: "waiting_approval", approval: { approvalId: "approval", options: [{ decision: "allow_once" }] } };
    if (action === "studio_get") return task;
    assert.deepEqual(args, { id: "t", approvalId: "approval", decision: "allow_once" });
    return { ...task, status: "needs_review", failureStage: "submitted" };
  });
  await f.tick(); f.restart(); await f.tick();
  await f.q.recover(f.batch, f.batch.jobs[0], "allow_once");
  f.q.retry(f.batch.id);
  await f.tick();
  assert.equal(f.batch.jobs[0].status, "needs_review");
  assert.deepEqual(f.calls.map(([a]) => a), ["studio_create", "studio_get", "studio_approve"]);
});

test("stop then resume a chain after restart, use the newest clip, stop automatically at target", async () => {
  const chain = { taskId: "start", accountId: "a", assetId: "original", steps: 6, sourceMs: 10000, target: 30 };
  let n = 0;
  const f = queueFor(makeBatch([input(1, "video")], "", ["a"], undefined, chain),
    (_, args) => result(args, "step" + ++n, (n + 1) * 10000));
  await f.tick();
  f.q.cancelRemaining(f.batch.id);
  f.restart(); await f.tick();
  assert.equal(f.calls.length, 1);
  f.q.resumeChain(f.batch.id);
  await f.tick(); await f.tick();
  assert.deepEqual(f.calls.map(([, a]) => [a.accountId, a.extendId]), [["a", "start"], ["a", "step1"]]);
  assert.deepEqual(f.batch.jobs.map(j => j.durationMs), [20000, 30000]);
  assert.equal(f.batch.chain.assetId, "original");
});
