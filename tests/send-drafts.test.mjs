import assert from "node:assert/strict";
import { test } from "node:test";
import { SendDrafts } from "../src/sendDrafts.ts";

for (const group of [false, true]) for (const success of [false, true]) {
  test(`${group ? "group" : "direct"} delayed ${success ? "success" : "failure"} cannot edit the next draft`, async () => {
    const text = { k: "A" }, files = { k: ["A.pdf"] };
    const routing = { replies: { k: "quote" }, targets: { k: ["one"] }, channels: { k: ["auto"] }, templates: { k: "template" } };
    const drafts = new SendDrafts(text, files, group ? routing : undefined);
    const pdf = Promise.withResolvers(), response = Promise.withResolvers();
    const a = drafts.take("k");
    const result = (async () => {
      await pdf.promise;
      assert.deepEqual(a.files, ["A.pdf"]);
      if (group) assert.deepEqual([a.replyToId, a.targets, a.channels, a.templateId], ["quote", ["one"], ["auto"], "template"]);
      drafts.settle(a, await response.promise);
    })();
    assert.equal(text.k, "");
    assert.deepEqual(files.k, []);
    text.k = "B";
    if (group) routing.targets.k.push("two");
    pdf.resolve();
    await Promise.resolve();
    response.resolve(success);
    await result;
    assert.equal(text.k, "B");
    assert.deepEqual(files.k, []);
    if (group) assert.deepEqual([routing.replies.k, routing.targets.k, routing.channels.k, routing.templates.k], [null, ["two"], [], ""]);
    assert.equal(drafts.recoverable("k").length, success ? 0 : 1);
    if (!success) {
      drafts.recover("k", a.version);
      assert.deepEqual([text.k, files.k], ["A", ["A.pdf"]]);
      if (group) assert.deepEqual(routing.targets.k, ["one"]);
      assert.equal(drafts.recoverable("k")[0].text, "B");
    }
  });
}

test("empty editor recovers automatically unless a new attachment is being read", () => {
  const text = { k: "A" }, files = { k: ["A.pdf"] };
  const drafts = new SendDrafts(text, files);
  const a = drafts.take("k");
  drafts.settle(a, false);
  assert.deepEqual([text.k, files.k], ["A", ["A.pdf"]]);
  const retry = drafts.take("k");
  drafts.settle(a, false);
  drafts.settle(retry, false, true);
  assert.deepEqual([text.k, files.k], ["", []]);
  assert.equal(drafts.recoverable("k")[0].version, retry.version);
});
