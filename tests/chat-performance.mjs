// Opt-in benchmark against the production frontend and paginated mock IPC.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { setupDesktop } from "./desktop-fixture.mjs";

const size = Number(process.env.CHAT_BENCH_SIZE || 1000);
const repeat = Number(process.env.CHAT_BENCH_REPEAT || 100);
const layout = process.env.CHAT_BENCH_LAYOUT || "lake";
const width = Number(process.env.CHAT_BENCH_WIDTH || 1360);
assert.ok(Number.isSafeInteger(size) && size >= 240);
assert.ok(Number.isSafeInteger(repeat) && repeat > 0);
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge",
  executablePath: process.env.CHROME_PATH,
});
const p95 = (times) => Math.round(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1] ?? 0);
try {
  for (const kind of ["direct", "group"]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, reducedMotion: process.env.CHAT_BENCH_MOTION || "reduce" });
    try {
      await setupDesktop(page);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname === "/" ? "/index.html" : url.pathname;
        if (url.hostname !== "mock.local" || !/^\/(?:index\.html|assets\/[\w.-]+)$/.test(path)) return route.abort();
        const types = { html: "text/html", js: "text/javascript", css: "text/css", png: "image/png", webp: "image/webp" };
        return route.fulfill({ contentType: types[path.split(".").at(-1)] || "application/octet-stream", body: readFileSync("dist" + path) });
      });
      await page.addInitScript(({ kind, size, layout }) => {
        localStorage.setItem("muse.board.layout", layout);
        localStorage.setItem("maam_language", kind === "direct" ? "en" : "zh-CN");
        const direct = kind === "direct";
        const sender = { providerId: "muse", uuid: "row-0" };
        const owner = direct ? "direct:muse:row-0:bench" : "group:g1";
        const messages = Array.from({ length: size }, (_, i) => ({
          id: "msg-" + i, role: i % 4 === 0 ? "user" : "assistant", status: "done", sender,
          senderName: "Muse 1", targets: [], createdAtMs: 1700000000000 + i * 60000,
          content: "**Report " + i + "**\n\n- English and 中文\n- [Link](https://example.invalid/)",
        }));
        const start = size - (direct ? 80 : 120);
        let version = 100;
        const api = window.__TAURI_INTERNALS__, invoke = api.invoke;
        api.invoke = async (cmd, args) => {
          if (cmd === "load_chat_history" && args.owner === owner) {
            return structuredClone(messages.slice(Math.max(0, args.before - 40), args.before));
          }
          const state = await invoke(cmd, args);
          if (cmd !== "get_manager_state" && cmd !== "get_board_state") return state;
          state.stateVersion = version;
          state.historyStarts = { [owner]: start };
          if (direct) {
            state.activeAccount = sender;
            state.cueDirectChats = [{ providerId: "muse", accountUuid: sender.uuid, activeTopicId: "bench", messages: messages.slice(start) }];
          } else {
            state.activeGroupId = "g1";
            state.groupChats = [{ id: "g1", name: "Test", members: [sender], messages: messages.slice(start),
              createdAtMs: 123, workflowMode: "parallel", sharedSkills: [], memberRoles: [], threadBindings: [] }];
          }
          return state;
        };
        window.benchUpdate = async (update) => {
          Object.assign(messages.at(-1), update);
          version++;
          window.listeners["manager-state-changed"]({ payload: await api.invoke("get_manager_state") });
        };
      }, { kind, size, layout });
      await page.goto("https://mock.local/");
      if (layout === "lake" && width < 1000) {
        await page.locator(".lake-actions button").first().click();
        await page.locator(".lake-links").getByRole("button", { name: kind === "direct" ? "Chat Center" : "会话中心", exact: true }).click();
      } else if (layout === "lake") await page.locator(".lake-shell > nav > button").nth(1).click();
      else {
        await page.locator(".mb-panel").waitFor();
        await page.keyboard.press("Escape");
      }
      await page.locator(".group-messages").waitFor();
      const profiler = process.env.CHAT_BENCH_PROFILE ? await page.context().newCDPSession(page) : null;
      if (profiler) {
        await profiler.send("Profiler.enable");
        await profiler.send("Profiler.start");
      }
      const stats = await page.evaluate(async ({ kind, repeat, size }) => {
        const frame = () => new Promise(requestAnimationFrame);
        const deadline = performance.now() + 360_000;
        const historyMs = [];
        const rows = () => [...document.querySelectorAll(".group-messages [data-msg-id]")];
        const ids = new Set(rows().map(row => row.dataset.msgId));
        let older, historyMax = 0;
        while ((older = document.querySelector("[data-history-before]"))) {
          const time = performance.now();
          older.click();
          while (older.isConnected && older.disabled && performance.now() < deadline) await frame();
          if (older.isConnected) throw Error("History button did not advance");
          const shown = rows();
          historyMax = Math.max(historyMax, shown.length);
          for (const row of shown) {
            if (ids.has(row.dataset.msgId)) throw Error("History repeats a message");
            ids.add(row.dataset.msgId);
          }
          if (document.querySelector(".group-messages").scrollTop > 2) throw Error("History page did not start at the top");
          historyMs.push(performance.now() - time);
        }
        if (rows()[0]?.dataset.msgId !== "msg-0") throw Error("Oldest message missing");
        const rendered = ids.size;
        const oldestPage = Math.ceil((size - (kind === "direct" ? 80 : 120)) / 40);
        document.querySelector(`[data-chat-page="${oldestPage - 1}"]`).click();
        if (!rows().some(row => row.dataset.msgId === "msg-40")) throw Error("Newer history page missing");
        document.querySelector('[data-chat-page="0"]').click();
        if (rows().at(-1)?.dataset.msgId !== "msg-" + (size - 1)) throw Error("Latest page missing");
        const draftSelector = kind === "direct" ? "#cue-direct-input" : "#group-chat-input";
        const draft = document.querySelector(draftSelector);
        draft.focus();
        draft.value = "草稿 draft";
        draft.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
        document.querySelector("#" + kind + "-search-toggle-btn").click();
        const searchMs = [];
        let count = 0;
        for (let i = 0; i < repeat; i++) {
          const input = document.querySelector("#" + kind + "-search-input");
          const start = performance.now();
          input.value = i % 2 ? "Report 0" : "中文";
          input.setSelectionRange(1, input.value.length);
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
          await frame();
          count = document.querySelectorAll(".group-messages [data-msg-id]").length;
          if (i % 2 ? rows()[0]?.dataset.msgId !== "msg-0" || count !== 1 : count !== 24) throw Error("Search result window is incorrect");
          document.querySelector(".group-messages").getBoundingClientRect();
          searchMs.push(performance.now() - start);
          const current = document.querySelector("#" + kind + "-search-input");
          if (document.activeElement !== current || current.selectionStart !== 1) throw Error("Search lost selection");
        }
        const finalLabel = document.querySelector(".chat-search-count")?.textContent;
        const input = document.querySelector("#" + kind + "-search-input");
        input.value = "中文";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        document.querySelector('[data-chat-page="1"]').click();
        if (rows().at(-1)?.dataset.msgId !== "msg-" + (size - 25)) throw Error("Older search matches missing");
        document.querySelector("#" + kind + "-search-clear-btn").click();
        if (rows().at(-1)?.dataset.msgId !== "msg-" + (size - 1)) throw Error("Closing search did not return to the latest messages");
        const latestContainer = document.querySelector(".group-messages");
        if (latestContainer.scrollHeight - latestContainer.clientHeight - latestContainer.scrollTop > 2) throw Error("Latest page did not scroll to the bottom");
        document.querySelector('[data-chat-page="1"]').click();
        const inputBefore = document.querySelector(draftSelector);
        inputBefore.focus();
        inputBefore.setSelectionRange(1, 3);
        const oldIds = rows().map(row => row.dataset.msgId);
        await window.benchUpdate({ status: "streaming" });
        if (document.querySelector(draftSelector).selectionStart !== 1) throw Error("Snapshot lost draft selection");
        if (kind === "group" && document.querySelector(draftSelector) !== inputBefore) throw Error("Group update replaced the focused composer");
        const oldRow = rows()[0];
        window.listeners["manager-stream-text"]({ payload: [kind === "direct" ? "direct:muse:row-0" : "group:g1", "msg-" + (size - 1), "stream changed"] });
        if (rows()[0] !== oldRow || rows().map(row => row.dataset.msgId).join() !== oldIds.join()) throw Error("Offscreen stream repainted history");
        if (document.querySelector(".group-messages").scrollTop > 2) throw Error("Snapshot moved the history page");
        document.querySelector('[data-chat-page="0"]').click();
        if (!rows().at(-1)?.textContent.includes("stream changed")) throw Error("Latest page lost a streamed update");
        await window.benchUpdate({ status: "done", content: "finished changed" });
        if (!rows().at(-1)?.textContent.includes("finished changed")) throw Error("Completion lost its final content");
        return { rendered, count, historyMax, draft: document.querySelector(draftSelector).value,
          historyMs, searchMs, label: finalLabel };
      }, { kind, repeat, size });
      if (profiler) {
        const { profile } = await profiler.send("Profiler.stop");
        writeFileSync(process.env.CHAT_BENCH_PROFILE + "-" + kind + ".cpuprofile", JSON.stringify(profile));
        await profiler.detach();
      }
      console.log({ kind, layout, width, size, repeat, rendered: stats.rendered,
        historyP95Ms: p95(stats.historyMs), searchP95Ms: p95(stats.searchMs) });
      assert.equal(stats.rendered, size);
      assert.ok(stats.historyMax <= 40);
      if (repeat % 2 === 0) assert.equal(stats.count, 1);
      assert.equal(stats.draft, "草稿 draft");
      assert.match(stats.label, new RegExp("/ " + size + "\\s*$"));
      assert.deepEqual(errors, []);
      if (width < 760) {
        assert.ok(await page.locator(kind === "direct" ? "#cue-direct-input" : "#group-chat-input").evaluate(input => input.clientWidth) >= 120, "Narrow composer collapsed");
      }
      if (process.env.CHAT_BENCH_SHOTS) {
        await page.evaluate(() => document.querySelector('[data-chat-page="1"]').click());
        await page.screenshot({ path: process.env.CHAT_BENCH_SHOTS + "/chat-" + layout + "-" + width + "-" + kind + ".png" });
      }
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
