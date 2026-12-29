import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { setupDesktop } from "./desktop-fixture.mjs";

// Exercise the actual chat renderers and delegated click handler without a desktop session.
test("archive recent and earlier attachments, retry locally and reopen by ID", async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `import './src/main';
        import {createRoot} from 'react-dom/client';
        import {Assets} from './src/board/Assets';
        window.showAssets = () => createRoot(document.getElementById('archive')).render(<Assets/>);`,
      loader: "tsx", resolveDir: process.cwd(),
    },
    plugins: [{ name: "isolated-chat", setup(builder) {
      builder.onLoad({ filter: /board[\\/]mount[.]tsx$/ }, () => ({
        contents: "export function mountBoard(open,state,actions){window.closeBoard=open && actions.close} export function updateBoard(){} export const boardHasPendingWork=()=>false;",
      }));
    } }],
    bundle: true, write: false, outdir: "out", jsx: "automatic",
    banner: { js: "const emptyExtensions = () => ({});" },
    define: { "import.meta.glob": "emptyExtensions" },
    loader: { ".png": "dataurl", ".webp": "dataurl", ".css": "empty" },
    external: ["pdfjs-dist/*"],
  });
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "msedge",
    executablePath: process.env.CHROME_PATH, headless: true,
  });
  try {
    for (const kind of ["direct", "group"]) {
      const page = await browser.newPage({ locale: "zh-CN" });
      page.setDefaultTimeout(4000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await setupDesktop(page);
      await page.route("**/*", (route) => route.request().isNavigationRequest()
        ? route.fulfill({ contentType: "text/html", body: '<div id="app"></div><div id="archive"></div>' })
        : route.abort());
      await page.goto("https://example.invalid/");
      await page.evaluate((kind) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const sender = { providerId: "muse", uuid: "row-0" };
        const direct = kind === "direct";
        const owner = direct ? "direct:muse:row-0:topic:1" : "group:g1";
        const message = (id) => ({ id, role: "assistant", status: "done", sender, senderName: "Test",
          targets: [], createdAtMs: 123, content: "private message", error: null,
          media: [{ kind: "file", localPath: id + ".txt", name: "same.txt", mimeType: "text/plain",
            textPreview: "private preview", url: "https://example.invalid/?private" },
            { kind: "file", name: "remote.txt", url: "https://example.invalid/remote" }],
        });
        window.archiveCalls = [];
        const rows = [];
        window.__TAURI_INTERNALS__.invoke = async (cmd, payload) => {
          if (cmd === "get_manager_state" || cmd === "get_board_state") {
            const state = await invoke(cmd, payload);
            state.historyStarts = { [owner]: 1 };
            if (direct) {
              state.activeAccount = sender;
              state.cueDirectChats = [{ providerId: "muse", accountUuid: "row-0", activeTopicId: "topic:1", messages: [message("new")] }];
            } else {
              state.activeGroupId = "g1";
              state.groupChats = [{ id: "g1", name: "Test", members: [sender], messages: [message("new")],
                createdAtMs: 123, workflowMode: "parallel", sharedSkills: [], memberRoles: [], threadBindings: [] }];
              window.repeatSnapshot = () => {
                state.stateVersion++;
                state.groupChats[0].messages[0].content = "updated " + state.stateVersion;
                window.listeners["manager-state-changed"]({ payload: structuredClone(state) });
              };
            }
            return state;
          }
          if (cmd === "load_chat_history" && payload.owner === owner) return [message("old")];
          if (cmd !== "board_workspace") return invoke(cmd, payload);
          const { action, args } = payload;
          window.archiveCalls.push(payload);
          if (action === "asset_list" || action === "asset_rescan") {
            if (action === "asset_rescan" && !rows.some((r) => r.id === "clip1")) {
              const clip = { ...rows[0], sourceKind: "studio", mimeType: "video/mp4", favorite: false };
              rows.push({ ...clip, name: "second.mp4", id: "clip2", taskId: "step2", extendId: "step1" },
                { ...clip, name: "first.mp4", id: "clip1", taskId: "step1" });
            }
            return structuredClone(rows.filter((r) => !!r.trashedAtMs === args.trashed));
          }
          const item = rows.find((r) => r.id === args.id);
          if (action === "asset_trash") item.trashedAtMs = 456;
          if (action === "asset_restore") item.trashedAtMs = null;
          if (action === "asset_favorite") item.favorite = args.value;
          if (action === "asset_archive") {
            if (window.archiveCalls.length === 1) throw Error("private path");
            const row = { ...args, id: args.sourceMessageId, name: args.originalName, sizeBytes: 12, archivedAtMs: 123 };
            if (row.id === "old") Object.assign(row, { sourceKind: "studio", project: "Blue Sky", batchId: "batch-1", mimeType: "image/png", prompt: "Golden sunrise", employeeId: "employee-1" });
            rows.push(row);
            return row;
          }
          return null;
        };
      }, kind);
      await page.addScriptTag({ content: outputFiles[0].text });
      await page.waitForFunction(() => window.__maamAppMounted);
      await page.evaluate(() => window.closeBoard());
      await page.waitForFunction(() => window.closeBoard === false);
      if (kind === "group") {
        const extraBindings = await page.evaluate(() => {
          const input = document.querySelector("#group-chat-input");
          input.focus();
          input.value = "草稿 draft";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.setSelectionRange(1, 3);
          const container = document.querySelector(".group-messages");
          const original = container.addEventListener;
          let count = 0;
          container.addEventListener = function (event, ...args) {
            if (event === "scroll") count++;
            return original.call(this, event, ...args);
          };
          for (let i = 0; i < 20; i++) window.repeatSnapshot();
          delete container.addEventListener;
          return { count, connected: container.isConnected, focused: document.activeElement === input,
            updated: container.textContent.includes("updated 21"), draft: input.value, caret: input.selectionStart };
        });
        assert.deepEqual(extraBindings, { count: 0, connected: true, focused: true, updated: true, draft: "草稿 draft", caret: 1 });
      }
      const button = page.locator("[data-asset-archive]");
      assert.equal(await button.count(), 1, kind + " " + errors.join(", "));
      assert.equal(await page.locator("[data-media-save-cache]").count(), 1);
      await button.click();
      await page.getByRole("button", { name: "重试归档" }).click();
      await page.locator("[data-history-owner]").click();
      await page.locator('[data-msg-id="old"] [data-asset-archive]').click();
      await page.evaluate(() => window.showAssets());
      await page.getByRole("button", { name: "打开原件" }).last().click();
      const calls = await page.evaluate(() => window.archiveCalls);
      assert.deepEqual(calls.map((c) => c.action), ["asset_archive", "asset_archive", "asset_archive", "asset_list", "asset_open"]);
      assert.deepEqual(calls[0], calls[1]);
      assert.equal(calls[2].args.sourceKind, kind);
      assert.equal(calls[2].args.sourceId, kind === "direct" ? "muse:row-0:topic:1" : "g1");
      assert.equal(calls[2].args.accountUuid, "row-0");
      assert.equal(calls[2].args.cacheFile, "old.txt");
      assert.deepEqual(calls[4].args, { id: "old" });
      assert.doesNotMatch(JSON.stringify(calls), /private/);
      const library = page.locator("#archive");
      const click = (name) => library.getByRole("button", { name, exact: true }).click();
      const search = library.getByRole("searchbox");
      await search.fill("sunrise");
      assert.equal(await library.locator("li").count(), 1);
      await search.fill("employee-1");
      await click("用作参考");
      assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem("muse-board.studio.references.v1"))), ["old"]);
      await search.fill("blue SKY");
      await library.getByLabel("类型", { exact: true }).selectOption("image");
      await library.getByLabel("批次", { exact: true }).selectOption("batch-1");
      await library.getByLabel("账号", { exact: true }).selectOption("row-0");
      await library.getByLabel("归档日期").fill("2020-01-01");
      assert.equal(await library.locator("li").count(), 0);
      await library.getByLabel("归档日期").fill("");
      assert.equal(await library.locator("li").count(), 1);
      await click("收藏素材");
      await click("收藏");
      await click("导出副本");
      await click("定位原件");
      await click("移入回收站");
      await library.getByText("已移入回收站，可随时恢复。").waitFor();
      assert.equal(await page.evaluate(() => sessionStorage.getItem("muse-board.studio.references.v1")), null);
      await click("回收站");
      await library.getByRole("button", { name: "恢复" }).waitFor();
      assert.equal(await library.getByRole("button", { name: "打开原件" }).count(), 0);
      await click("恢复");
      await click("收藏");
      await click("重新扫描");
      await library.getByRole("button", { name: "取消收藏" }).waitFor();
      const updates = await page.evaluate(() => window.archiveCalls.slice(5));
      for (const action of ["asset_favorite", "asset_export", "asset_reveal", "asset_trash", "asset_restore"]) {
        assert.equal(updates.find((c) => c.action === action)?.args.id, "old");
      }
      assert.equal(updates.at(-1).action, "asset_rescan");
      await click("全部");
      await click("查看续接链 · 2");
      await library.getByText("first.mp4").waitFor();
      await library.locator("li").filter({ hasText: "first.mp4" }).getByRole("button", { name: "移入回收站" }).click();
      await library.getByText("first.mp4").waitFor({ state: "detached" });
      assert.equal(await library.getByText("second.mp4").count(), 1);
      await click("回收站");
      await library.getByRole("button", { name: "恢复" }).waitFor();
      assert.equal(await page.evaluate(() => window.archiveCalls.at(-1).action), "asset_list");
      assert.deepEqual(await page.evaluate(() => [...window.calls, ...window.actions]), []);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
