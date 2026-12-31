import assert from "node:assert/strict";
import test from "node:test";
import { panFraction, panLimits } from "../src/board/imagePan.ts";

for (const ratio of [16 / 9, 9 / 16]) {
  test(`4x edge drag remains visible through shrink and restore (${ratio})`, () => {
    const initial = panLimits(1400, 900, ratio, 4);
    const x = panFraction(9999, initial.x), y = panFraction(-9999, initial.y);
    assert.deepEqual([x, y], [1, -1]);
    for (const [width, height] of [[700, 600], [320, 800], [1400, 900]]) {
      const limits = panLimits(width, height, ratio, 4);
      const pixel = Math.min(width / ratio, height) * 4;
      assert.ok(x * limits.x - pixel * ratio / 2 < 0);
      assert.ok(y * limits.y + pixel / 2 > 0);
      assert.deepEqual(panLimits(width, height, ratio, 1), { x: 0, y: 0 });
    }
  });
}

test("letterboxed axes stay centered and partial drags scale proportionally", () => {
  const limits = panLimits(1400, 700, 0.25, 4);
  assert.deepEqual(limits, { x: 0, y: 1050 });
  assert.equal(panFraction(500, limits.x), 0);
  assert.equal(panFraction(525, limits.y) * panLimits(700, 350, 0.25, 4).y, 262.5);
});
