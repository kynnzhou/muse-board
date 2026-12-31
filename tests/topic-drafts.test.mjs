import { test } from "node:test";
import assert from "node:assert/strict";
import { AttachmentReads, TopicDrafts } from "../src/topicDrafts.ts";

test("ordinary switch, new topic and search jump preserve separate text, notes and files", () => {
  const drafts = new TopicDrafts();
  const visit = (activeTopicId, provider = "muse", uuid = "u") =>
    drafts.key(provider, uuid, { activeTopicId, messages: [] });
  const contents = new Map();
  contents.set(visit("A"), ["A note", "A.pdf"]);
  assert.equal(contents.get(visit("B")), undefined);
  contents.set(visit("B"), ["B"]);
  assert.equal(contents.get(visit("new")), undefined);
  assert.deepEqual(contents.get(visit("A")), ["A note", "A.pdf"]);
  assert.equal(contents.get(visit("A", "cue")), undefined);
  assert.equal(contents.get(visit("A", "muse", "v")), undefined);
});

test("temporary draft follows creation or the original archived message, never a search result", () => {
  const drafts = new TopicDrafts();
  const key = (chat, creating) => drafts.key("muse", "u", chat, creating);
  const messages = [{ id: "first" }];
  const temp = key();
  assert.equal(key({ activeTopicId: "created", messages }, true), temp);
  assert.equal(key({ activeTopicId: "created", messages }), temp);
  const legacy = key({ messages });
  assert.notEqual(key({ activeTopicId: "B", messages: [], archivedTopics: [{ id: "A", messages }] }), legacy);
  assert.equal(key({ activeTopicId: "A", messages }), legacy);
  const empty = key({ messages: [], archivedTopics: [{ id: "B", messages }] });
  assert.notEqual(key({ activeTopicId: "B", messages }), empty);
  const another = key();
  assert.notEqual(key({ activeTopicId: "background", messages }), another);
});

test("pending attachment reads block only their own draft until settled", async () => {
  const reads = new AttachmentReads(), file = Promise.withResolvers();
  const pending = reads.run("A", () => file.promise);
  assert.equal(reads.busy("A"), true);
  assert.equal(reads.busy("B"), false);
  file.resolve();
  await pending;
  assert.equal(reads.busy("A"), false);
});
