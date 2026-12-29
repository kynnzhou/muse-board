import test from "node:test";
import assert from "node:assert/strict";
import { rememberSize, loadMediaUrl } from "../src/mediaResources.ts";

test("concurrent consumers share one revocable blob URL and retries work", async () => {
  const cache = new Map();
  let decodes = 0;
  const load = read => loadMediaUrl("a", cache, read, cache.set.bind(cache),
    () => { decodes++; return new Uint8Array([1]); });
  await assert.rejects(load(async () => { throw Error("read"); }));
  const urls = await Promise.all(Array.from({ length: 8 }, () => load(async () => ({ dataBase64: "AQ==" }))));
  assert.equal(new Set(urls).size, 1);
  assert.equal(await load(assert.fail), urls[0]);
  assert.equal(decodes, 1);
  URL.revokeObjectURL(urls[0]);
});

test("media layout hints are bounded and refreshed keys survive eviction", () => {
  const cache = new Map();
  for (let i = 0; i < 512; i++) rememberSize(cache, String(i), { width:i, height:1 });
  rememberSize(cache, "0", { width:50, height:50 });
  rememberSize(cache, "512", { width:10, height:10 });
  assert.equal(cache.size, 512);
  assert.equal(cache.get("0").width, 50);
  assert.equal(cache.has("1"), false);
});
