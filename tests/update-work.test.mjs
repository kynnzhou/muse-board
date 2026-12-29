import { test } from "node:test";
import assert from "node:assert/strict";
import { pendingUpdateWork } from "../src/board/updateWork.ts";

const idle = { accounts: [], running: 0 };
const batch = (paused, ...statuses) => ({ paused, jobs: statuses.map(status => ({ status })) });
const blocked = (...batches) => pendingUpdateWork(idle, JSON.stringify(batches));

test("isolated tasks reserve accounts even when only approval is pending", () => {
  assert.equal(pendingUpdateWork(idle, null), false);
  assert.equal(pendingUpdateWork({ accounts: [], running: 1 }, null), true);
  assert.equal(pendingUpdateWork({ accounts: ["a"], running: 0 }, null), true);
});

test("pausing Studio stops dispatch but does not stop tasks already sent", () => {
  assert.equal(blocked(batch(true, "queued")), false);
  assert.equal(blocked(batch(true, "queued"), batch(false, "done", "queued")), true);
  for (const status of ["submitting", "submitted", "running", "waiting_approval"]) {
    assert.equal(blocked(batch(true, "queued", status)), true, status);
  }
  assert.equal(blocked(batch(false, "done", "cancelled", "failed", "needs_review", "download_pending")), false);
});

test("unreadable task state cannot be mistaken for idle", () => {
  assert.throws(() => pendingUpdateWork({}, null));
  assert.throws(() => pendingUpdateWork(idle, "["));
  assert.throws(() => pendingUpdateWork(idle, "[{}]"));
});
