import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";

// Exercise the actual board markup without starting a desktop WebView.
const { outputFiles } = await build({
  entryPoints: ["src/board/Board.tsx"], platform: "node", packages: "external",
  bundle: true, write: false, outdir: "out", jsx: "automatic",
  loader: { ".png": "empty", ".webp": "empty" },
});
const module = {};
const storage = { getItem: key => key === "maam_language" ? "zh-CN" : null };
const document = { documentElement: { dataset: { platform: "windows" } } };
const window = { matchMedia: () => ({ matches: false }) };
const require = createRequire(import.meta.url);
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { BoardQueue } = await import("../src/board/queue.ts");
const code = outputFiles.find(f => f.path.endsWith(".js")).text;
new Function("module", "require", "document", "window", "localStorage", code)(module, require, document, window, storage);

function render(queue, lake) {
  return renderToStaticMarkup(createElement(module.exports.Board, { open: true, queue, lake }));
}

test("fresh board leads with adding an account and distinct account and employee navigation", () => {
  const html = render(new BoardQueue({}));
  assert.match(html, /class="mb-guide".*?<section[^>]*>.*?<button[^>]*>添加 Muse 账号<\/button>/s);
  assert.doesNotMatch(html, /打开员工/);
  assert.match(html, /aria-label="账号管理"[^>]*><svg[^>]*lucide-users-round/);
  assert.match(html, /aria-label="员工"[^>]*><svg[^>]*lucide-contact/);
});

test("lake quick accounts expose separate queue and approval labels and markers", () => {
  const queue = new BoardQueue({});
  queue.pause(true);
  queue.update({ stateVersion: 1, accounts: ["A", "B"].map(uuid => ({
    providerId: "muse", uuid, alias: uuid, authState: "authenticated",
  })), cueDirectChats: [{ providerId: "muse", accountUuid: "B", messages: [
    { id: "pending", role: "assistant", status: "waiting_approval", content: "" },
  ] }] });
  queue.enqueue({ A: "queued" });
  const html = render(queue, { mode: "board" });
  assert.match(html, /title="A · 排队中" aria-label="A · 排队中"[^>]*>.*?lake-dot is-queued/);
  assert.match(html, /title="B · 待审批" aria-label="B · 待审批"[^>]*>.*?lake-dot is-review/);
});
