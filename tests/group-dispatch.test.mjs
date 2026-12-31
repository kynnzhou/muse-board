import { test } from "node:test";
import assert from "node:assert/strict";
import { groupMessageBody, groupResendBody } from "../src/groupDispatch.ts";

test("only the authored group message is routed; resend keeps resolved recipients", () => {
  for (const [prompt, attachment] of [["请总结", "@「全体成员」"], ["", "@乙"], ["@乙 请总结", "@「全体成员」"]]) {
    const body = groupMessageBody(prompt, attachment);
    assert.equal(body.content, prompt);
    assert.equal(body.textAttachment, attachment);
    const stored = [prompt, attachment].filter(Boolean).join("\n\n");
    assert.deepEqual(groupResendBody(stored, ["甲"]), { content: "", textAttachment: stored, targetMembers: ["甲"] });
    assert.equal(groupResendBody(stored, []), null);
  }
});
