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

test("a new approval on the same task needs explicit re-selection even when filters change", () => {
  const task = approvalId => ({ id: "A", status: "waiting_approval", approval: { approvalId } });
  const first = reconcileSelection(selectTask("A", "all"), "all", [task("first")]);
  assert.equal(first.approvalId, "first");
  assert.equal(reconcileSelection(first, "all", [task("first")]), first);
  for (const filters of ["all", "pending"]) {
    const changed = reconcileSelection(first, filters, [task("second")]);
    assert.ok(changed.changed);
    assert.equal(changed.approvalId, "first");
    assert.equal(reconcileSelection(changed, filters, [task("second")]), changed);
    assert.equal(reconcileSelection(selectTask("A", filters), filters, [task("second")]).approvalId, "second");
  }
});
