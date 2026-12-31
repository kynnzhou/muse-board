import assert from "node:assert/strict";
import { test } from "node:test";
import { currentTopicId, deferDeletion, deletionTarget } from "../src/topicDeletion.ts";

test("confirmation binds the displayed topic including paged messages, not the next active topic", () => {
  const chat = { providerId: "muse", accountUuid: "u", activeTopicId: "A", activeTopicTitle: "First",
    messages: [{ id: "a", status: "done" }], archivedTopics: [{ id: "B", title: "Old", messages: [{ id: "b" }] }] };
  const state = { cueDirectChats: [chat], historyStarts: { "direct:muse:u:A": 30, "direct:muse:u:B": 10 } };
  const target = (id, current) => deletionTarget(state, "muse", "u", id, current);
  assert.equal(target("A", true).title, "First");
  assert.equal(target("A", true).args.expectedCount, 31);
  assert.equal(target("B", false).args.expectedCount, 11);
  assert.equal(target("B", true), undefined);
  assert.equal(target("__current__", true), undefined);
  for (const status of ["queued", "sending", "streaming", "waiting_approval"]) {
    chat.messages[0].status = chat.archivedTopics[0].messages[0].status = status;
    assert.ok(target("A", true).busy && target("B", false).busy);
  }
  chat.activeTopicId = null;
  assert.equal(target("A", true), undefined);
  const legacy = currentTopicId(chat);
  assert.equal(target(legacy, true).args.expectedLastId, "a");
  chat.messages.push({ id: "next" });
  assert.equal(target(legacy, true), undefined);
});

test("undo cancels the write; a confirmed deletion runs once after five seconds", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let writes = 0;
  const schedule = () => deferDeletion(() => {}, () => writes++);
  const undo = schedule();
  t.mock.timers.tick(4000);
  undo();
  t.mock.timers.tick(5000);
  assert.equal(writes, 0);
  schedule();
  t.mock.timers.tick(4999);
  assert.equal(writes, 0);
  t.mock.timers.tick(5001);
  assert.equal(writes, 1);
});
