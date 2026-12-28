import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseFile,
  empty,
  append,
  latest,
  validName,
} from "../src/board/library.ts";
import { parseReply, request, pathFor } from "../src/board/team-sync.ts";
import { BoardQueue } from "../src/board/queue.ts";
test("Markdown header and source remain intact", () => {
  const body = '---\r\nname: "my-role"\r\n---\r\n# Title\n';
  assert.deepEqual(parseFile("SKILL.md", body, "skill"), {
    name: "my-role",
    body,
  });
  assert.equal(parseFile("复盘.md", body, "memory").name, "复盘");
  assert.throws(() => parseFile("SKILL.md", "no header", "skill"));
  assert.throws(() => parseFile("test.md", "a".repeat(24001), "skill"));
});
test("restoring a revision keeps all history and does not change other types", () => {
  const old = append(empty(), "skill", "导演", "a", "first");
  const edited = append(old, "skill", "导演", "b", "second");
  const next = append(
    append(edited, "memory", "导演", "note", "other"),
    "skill",
    "导演",
    "a",
    "restore",
  );
  assert.equal(latest(old.items[0]).body, "a");
  assert.deepEqual(
    next.items[0].versions.map((v) => v.body),
    ["a", "b", "a"],
  );
  assert.equal(latest(next.items[1]).body, "note");
  assert.throws(() => append(next, "skill", "导演", "a", "same"));
});
test("only fixed custom skill and topic paths", () => {
  for (const name of [
    "../a",
    "a/b",
    "A.md",
    "~",
    "a\\b",
    "con",
    "file\n",
    "a b",
    "a;pwd",
  ])
    assert.equal(validName(name), false);
  assert.equal(
    pathFor("skill", "导演"),
    "~/workspace/custom-skills/导演/SKILL.md",
  );
  assert.equal(pathFor("memory", "x"), "~/memory/topics/x.md");
  assert.throws(() => request("write", "skill", "a", "new"));
  assert.throws(() => request("write", "skill", "a", "same", "same"));
  assert.ok(
    request("write", "skill", "a", "new", null).prompt.includes(
      '"expected":null',
    ),
  );
});
test("foreign, malformed and ambiguous replies cannot be saved", () => {
  const req = request("read", "memory", "note");
  const id = req.id;
  for (const obj of [
    { id: "wrong", body: "test" },
    { id, saved: true },
    { id, body: "" },
    { id, body: "ok", saved: true },
  ])
    assert.throws(() => parseReply(req, JSON.stringify(obj)));
  assert.deepEqual(parseReply(req, JSON.stringify({ id, body: null })), {
    body: null,
  });
  const list = request("list", "skill");
  assert.throws(() =>
    parseReply(list, JSON.stringify({ id: list.id, names: ["../../test"] })),
  );
});
test("team requests do not replace unsent user drafts when transport fails", async () => {
  const queue = new BoardQueue({
    send: async () => {
      throw Error("offline");
    },
  });
  queue.update({
    accounts: [
      { uuid: "account", providerId: "muse", authState: "authenticated" },
    ],
    cueDirectChats: [],
    stateVersion: 1,
  });
  let restore = 0;
  queue.restore = () => restore++;
  queue.enqueue({ account: "private team request" }, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(restore, 0);
  assert.equal(queue.rows()[0].phase, "error");
});

test("only a matching single-file read can be recovered", async () => {
  const { lastRead } = await import("../src/board/team-sync.ts");
  for (const kind of ["skill", "memory"]) {
    const { id, prompt } = request("read", kind, "project-1");
    const raw = JSON.stringify({ id, body: "完整正文" });
    assert.deepEqual(lastRead(kind, prompt, raw), {
      name: "project-1",
      body: "完整正文",
    });
    assert.equal(lastRead(kind, prompt, "not JSON"), undefined);
    assert.equal(
      lastRead(kind, prompt, JSON.stringify({ id: "foreign", body: "x" })),
      undefined,
    );
    assert.equal(
      lastRead(kind, prompt, JSON.stringify({ id, body: null })),
      undefined,
    );
    assert.equal(lastRead(kind, prompt + " extra", raw), undefined);
    assert.equal(
      lastRead(kind === "skill" ? "memory" : "skill", prompt, raw),
      undefined,
    );
  }
});
