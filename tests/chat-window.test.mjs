import assert from "node:assert/strict";
import test from "node:test";
import { chatWindow } from "../src/chatWindow.ts";

const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);

test("keeps live messages intact and visits each history row exactly once", () => {
  const old = range(0, 95), live = range(95, 215);
  assert.equal(chatWindow(old, live, false, 0).recent, live);
  const pages = [3, 2, 1].map(page => chatWindow(old, live, false, page));
  assert.deepEqual(pages.map(view => view.history.length), [15, 40, 40]);
  assert.deepEqual(pages.flatMap(view => view.history), old);
  assert.ok(pages.every(view => view.recent.length === 0));
  assert.equal(chatWindow(old, live, false, 100).page, 3);
});

test("search pages can cross the boundary between history and live messages", () => {
  const old = range(0, 42), live = range(42, 49);
  const pages = [2, 1, 0].map(page => chatWindow(old, live, true, page));
  assert.deepEqual(pages.map(view => view.history.length + view.recent.length), [1, 24, 24]);
  assert.deepEqual(pages.flatMap(view => [...view.history, ...view.recent]), range(0, 49));
  assert.deepEqual(chatWindow([], [], true, 20), { page: 0, maxPage: 0, history: [], recent: [] });
});
