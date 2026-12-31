import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileSelection, selectTask } from "../src/board/taskSelection.ts";

test("a poll never transfers a filtered approval to the next task", () => {
  const a = { id: "A" }, b = { id: "B" };
  const first = reconcileSelection(selectTask("other", "all"), "pending", [a, b]);
  assert.equal(first.pinned, "A");
  const stale = reconcileSelection(first, "pending", [b]);
  assert.equal(stale.changed, true);
  assert.equal(stale.pinned, "A");
  assert.equal(reconcileSelection(stale, "all", [b, a]), stale);
  assert.equal(reconcileSelection(selectTask("B", "pending"), "pending", [b]).changed, false);
});
