import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRow, csvText, parseRows } from "../src/board/studioImport.ts";
import { exportBatch, makeBatch, matchesJob, restoreQueue, StudioQueue } from "../src/board/studioQueue.ts";

const input = (line = 1, kind = "image") => ({ prompt: "场景 " + line, kind, line, repeat: 1, referenceIds: [] });
const done = (args, id) => ({ ...args, id, status: "done", assetIds: ["file-" + id], result: { media: [{ kind: args.kind }] } });
function fixture(batch, handler) {
  const calls = [];
  const saves = [];
  const queue = new StudioQueue([], async (action, args) => {
    calls.push({ action, args });
    return handler(action, args, calls.length);
  }, state => saves.push(JSON.stringify(state)));
  queue.add(batch);
  return { queue, calls, saves, jobs: () => queue.batches[0].jobs };
}

test("confirmed batches continue offscreen without replaying manual or restart pauses", async () => {
  const b = makeBatch([input(1), input(2)], "", ["a"]);
  const f = fixture(b, (action, args, n) => done(args, "t" + n));
  const tick = () => f.queue.tick(["a"]);
  f.queue.setVisible(false);
  await tick();
  assert.equal(f.jobs()[0].status, "done");
  assert.equal(restoreQueue(f.saves.at(-1))[0].paused, true);
  f.queue.pause(b.id, true);
  f.queue.setVisible(true);
  f.queue.setVisible(false);
  await tick();
  assert.equal(f.calls.length, 1);
  f.queue.pause(b.id, false);
  await tick();
  f.queue.setVisible(true);
  await tick();
  assert.deepEqual(f.calls.map(c => c.args.requestId), b.jobs.map(j => j.requestId));
});

test("optional pause on leave keeps polling but requires explicit resume for new creates", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const b = makeBatch([input(1), input(2)], "", ["a", "b"]);
  const f = fixture(b, (action, args) => action === "studio_create"
    ? { ...args, status: "submitted", id: "first" } : done(f.calls[0].args, "first"));
  const tick = () => f.queue.tick(["a", "b"]);
  await tick();
  f.queue.setPauseOnLeave(b.id, true);
  const timer = setInterval(tick, 1800);
  f.queue.setVisible(false);
  t.mock.timers.tick(5400);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.jobs()[0].status, "done");
  assert.ok(JSON.parse(f.saves.at(-1))[0].paused);
  f.queue.setVisible(true);
  await tick();
  assert.deepEqual(f.calls.map(c => c.action), ["studio_create", "task_get"]);
  f.queue.pause(b.id, false);
  await tick();
  assert.equal(f.calls.at(-1).action, "studio_create");
  clearInterval(timer);
});

test("a late pre-dispatch refusal stays paused after returning", async () => {
  const pending = Promise.withResolvers();
  const f = fixture(makeBatch([input()], "", ["a"]), () => pending.promise);
  f.queue.setPauseOnLeave(f.queue.batches[0].id, true);
  const first = f.queue.tick(["a"]);
  f.queue.setVisible(false);
  f.queue.setVisible(true);
  pending.reject(Error("提交前失败 · 已达到工作台并发上限"));
  await first;
  await f.queue.tick(["a"]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.jobs()[0].status, "queued");
});

test("TXT preserves line numbers, skips comments and respects defaults", () => {
  const rows = parseRows("\uFEFF # comment\r\n\n 图, 一 \r\n视频", "video", "2", "test.TXT");
  assert.deepEqual(rows.map(x => [x.line, x.prompt, x.kind, x.repeat]), [[3, "图, 一", "video", "2"], [4, "视频", "video", "2"]]);
  assert.throws(() => parseRows("\n# ignored", "image", "1"), /没有/);
  assert.throws(() => parseRows("x\n".repeat(1001), "image", "1"), /1000/);
});

test("CSV preserves quotes, embedded newlines, reference and repairable invalid fields", () => {
  const rows = parseRows('\uFEFFprompt,mode,reference,repeat,kind\r\n"a,""b""\nc",reference,C:\\demo\\ref.png,2,video\r\nx,,,9,other', "image", "1");
  assert.deepEqual(checkRow(rows[0], [{ id: "image1", name: "ref.png" }]), {
    line: 2, kind: "video", prompt: 'a,"b"\nc', repeat: 2, referenceIds: ["image1"],
  });
  assert.equal(rows[1].line, 4);
  assert.match(checkRow(rows[1], []), /图片或视频/);
  assert.match(checkRow({ ...rows[1], kind: "image" }, []), /重复次数/);
  assert.match(checkRow({ ...rows[0], prompt: " " }, []), /提示词/);
  assert.match(checkRow(rows[0], []), /未找到/);
  const same = ["a", "b"].map(id => ({ id, name: "ref.png" }));
  assert.match(checkRow(rows[0], same), /同名/);
  assert.deepEqual(checkRow({ ...rows[0], reference: "b" }, same).referenceIds, ["b"]);
  assert.match(checkRow({ ...rows[0], mode: "text" }, same), /文字模式/);
});

test("malformed CSV fails before replacing draft and exported cells cannot start formulas", () => {
  for (const bad of ["x,y\na,b", "prompt,prompt\na,b", 'prompt\n"abc', 'prompt\n"abc"x', "prompt\na,b"]) {
    assert.throws(() => parseRows(bad, "image", "1", "demo.csv"));
  }
  assert.equal(csvText([['a"b', "=3+5", " +2", "x,y"]]), '\uFEFF"a""b","\'=3+5","\' +2","x,y"');
  assert.throws(() => makeBatch(Array(251).fill({ ...input(), repeat: 4 }), "", []), /1000/);
});

test("three rows keep the original output mapping, retry only a known failure with a fresh request", async () => {
  const b = makeBatch([input(1), input(2), input(3)], "样例", ["a"]);
  const f = fixture(b, (_, args, n) => n === 2 ? { ...args, status: "failed", id: "t2", result: { error: "failed" } } : done(args, "t" + n));
  for (let n = 0; n < 3; n++) await f.queue.tick(["a"]);
  assert.deepEqual(f.jobs().map(j => j.status), ["done", "failed", "done"]);
  for (const j of f.jobs()) f.queue.retry(b.id, j.requestId);
  await f.queue.tick(["a"]);
  assert.deepEqual(f.jobs().map(j => [j.line, j.assetIds[0]]), [[1, "file-t1"], [2, "file-t4"], [3, "file-t3"]]);
  assert.equal(f.calls.length, 4);
  assert.notEqual(f.calls[1].args.requestId, f.calls[3].args.requestId);
  assert.ok(f.calls.every(c => c.args.batchId === b.id && c.args.project === "样例"));
  assert.match(exportBatch(f.queue.batches[0]), /file-t4/);
});

test("persist before create, reconcile by task ID after restart, never auto replay unknown jobs", async () => {
  const batch = makeBatch([{ ...input(), repeat: 2 }], "", []);
  const f = fixture(batch, (action, args) => {
    if (action === "studio_create") {
      assert.equal(JSON.parse(f.saves.at(-1))[0].jobs[0].status, "submitting");
      return { ...args, accountId: "a", status: "submitted", id: "t" };
    }
    return { id: "t", status: "needs_review", accountId: "a" };
  });
  await f.queue.tick(["a"]);
  const interrupted = restoreQueue(f.saves[1])[0];
  assert.equal(interrupted.jobs[0].status, "needs_review");
  assert.ok(interrupted.paused);
  const restored = restoreQueue(f.saves.at(-1));
  const calls = [];
  const q = new StudioQueue(restored, async (action, args) => {
    calls.push(action); return { ...args, accountId: "a", status: "needs_review" };
  }, () => {});
  await q.tick(["a"]);
  q.retry(batch.id, batch.jobs[0].requestId);
  await q.tick(["a"]);
  assert.deepEqual(calls, ["task_get"]);
  assert.equal(q.batches[0].jobs[0].status, "needs_review");
  assert.equal(q.batches[0].jobs[1].status, "queued");
});

test("approval holds only its owner, pause keeps polling, cancel remaining never cancels submitted tasks", async () => {
  const b = makeBatch([{ ...input(), repeat: 3 }], "", ["a", "b"]);
  const f = fixture(b, (action, args) => {
    if (action === "studio_cancel") return true;
    const accountId = args.accountId || args.id;
    return { ...args, accountId, id: accountId, status: "waiting_approval" };
  });
  await f.queue.tick(["a", "b"]);
  await f.queue.tick(["a", "b"]);
  f.queue.pause(b.id, true);
  await f.queue.tick(["a", "b"]);
  assert.deepEqual(f.calls.filter(c => c.action === "studio_create").map(c => c.args.accountId), ["a", "b"]);
  assert.equal(f.calls.filter(c => c.action === "task_get").length, 3);
  f.queue.cancelRemaining(b.id);
  await f.queue.cancel(b, f.jobs()[0]);
  assert.deepEqual(f.jobs().map(j => j.status), ["cancelled", "waiting_approval", "cancelled"]);
});

test("busy pauses the batch, other create errors and missing archived media require review", async () => {
  for (const [error, status] of [["账号繁忙", "failed"], ["连接中断", "needs_review"]]) {
    const b = makeBatch([input(), input(2)], "", ["a"]);
    const f = fixture(b, () => { throw Error(error); });
    await f.queue.tick(["a"]); await f.queue.tick(["a"]);
    assert.equal(f.jobs()[0].status, status);
    assert.equal(f.calls.length, 1);
    assert.ok(f.queue.batches[0].paused);
  }
  for (const task of [{ result: { content: "done" } }, { assetIds: ["a"], result: { media: [{ kind: "video" }] } }]) {
    const f = fixture(makeBatch([input()], "", []), () => ({ ...task, id: "t", status: "done", accountId: "a" }));
    await f.queue.tick(["a"]);
    assert.equal(f.jobs()[0].status, "needs_review");
  }
});

test("manual association requires matching prompt, owner and unique task", async () => {
  const b = makeBatch([input()], "", ["a"]);
  const t = done({ ...input(), accountId: "a" }, "t");
  assert.ok(matchesJob(b.jobs[0], t, b));
  for (const patch of [{ accountId: "b" }, { prompt: "unrelated" }, { batchId: "other" }, { requestId: "wrong" }])
    assert.ok(!matchesJob(b.jobs[0], { ...t, ...patch }, b));
  const f = fixture(b, action => { if (action === "studio_create") throw Error("lost"); return t; });
  await f.queue.tick(["a"]);
  await f.queue.check(b, f.jobs()[0], t.id);
  assert.equal(f.jobs()[0].status, "done");
});

test("extension pins original owner and uses exactly the previous archived task as extendId", async () => {
  const source = { taskId: "original", assetId: "clip", accountId: "a", steps: 2 };
  assert.throws(() => makeBatch([input(1, "video")], "", ["b"], undefined, source));
  const b = makeBatch([input(1, "video")], "", ["a"], undefined, source);
  const f = fixture(b, (_, args, n) => done(args, "step" + n));
  await f.queue.tick(["b"]);
  assert.equal(f.calls.length, 0);
  for (let i = 0; i < 3; i++) await f.queue.tick(["a", "b"]);
  assert.deepEqual(f.calls.map(c => [c.args.accountId, c.args.extendId]), [["a", "original"], ["a", "step1"]]);
  assert.equal(f.jobs()[1].extendId, "step1");
});

test("duration plans wait for verified length and stop at target", async () => {
  const chain = { taskId: "source", assetId: "clip", accountId: "a", steps: 6, target: 30 };
  const b = makeBatch([input(1, "video")], "", ["a"], undefined, chain);
  const f = fixture(b, (_, args, n) => done(args, "t" + n));
  await f.queue.tick(["a"]); await f.queue.tick(["a"]);
  assert.equal(f.calls.length, 1);
  assert.throws(() => f.queue.confirmDuration(b.id, "unrelated", 10));
  f.queue.confirmDuration(b.id, "t1", 20);
  await f.queue.tick(["a"]);
  f.queue.confirmDuration(b.id, "t2", 30);
  await f.queue.tick(["a"]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.jobs().length, 2);
});

test("a slow submission cannot duplicate itself or block another authorized account", async () => {
  const b = makeBatch([input(1), input(2)], "", ["a", "b"]);
  const pending = Promise.withResolvers();
  const f = fixture(b, (_, args) => args.accountId === "a" ? pending.promise : done(args, "second"));
  const firstTick = f.queue.tick(["a", "b"]);
  await f.queue.tick(["a", "b"]);
  await f.queue.tick(["a", "b"]);
  assert.deepEqual(f.calls.map(c => c.args.accountId), ["a", "b"]);
  assert.deepEqual(f.jobs().map(j => j.status), ["submitting", "done"]);
  pending.resolve(done(f.calls[0].args, "first"));
  await firstTick;
  assert.deepEqual(f.jobs().map(j => j.taskId), ["first", "second"]);
});

test("a storage failure prevents dispatch and the reference limit is validated before enqueue", async () => {
  const b = makeBatch([input()], "", ["a"]);
  let sent = 0;
  const queue = new StudioQueue([b], () => sent++, () => { throw Error("quota"); });
  await assert.rejects(queue.tick(["a"]), /quota/);
  assert.equal(sent, 0);
  assert.throws(() => makeBatch([{ ...input(), referenceIds: Array(7).fill("x") }], "", []), /6 张/);
  assert.throws(() => makeBatch([input()], "", [], { taskId: "t", assetId: "unselected" }), /参考图/);
});

test("a failed or unknown source blocks all dependent steps until resolved", async () => {
  const chain = { taskId: "source", assetId: "clip", accountId: "a", steps: 2 };
  for (const status of ["needs_review", "failed", "cancelled"]) {
    const b = makeBatch([input(1, "video")], "", ["a"], undefined, chain);
    const f = fixture(b, (_, args) => ({ ...args, id: "t", status }));
    await f.queue.tick(["a"]); await f.queue.tick(["a"]);
    assert.equal(f.calls.length, 1);
    assert.equal(f.jobs()[1].status, "queued");
  }
});
