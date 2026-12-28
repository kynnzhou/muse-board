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
        contents: "export function mountBoard(){} export function updateBoard(){} export const boardHasPendingWork=()=>false;",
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
          if (cmd === "get_manager_state") {
            const state = await invoke(cmd, payload);
            state.historyStarts = { [owner]: 1 };
            if (direct) {
              state.activeAccount = sender;
              state.cueDirectChats = [{ providerId: "muse", accountUuid: "row-0", activeTopicId: "topic:1", messages: [message("new")] }];
            } else {
              state.activeGroupId = "g1";
              state.groupChats = [{ id: "g1", name: "Test", members: [sender], messages: [message("new")],
                createdAtMs: 123, workflowMode: "parallel", sharedSkills: [], memberRoles: [], threadBindings: [] }];
            }
            return state;
          }
          if (cmd === "load_chat_history" && payload.owner === owner) return [message("old")];
          if (cmd !== "board_workspace") return invoke(cmd, payload);
          const { action, args } = payload;
          window.archiveCalls.push(payload);
          if (action === "asset_list") return rows;
          if (action === "asset_archive") {
            if (window.archiveCalls.length === 1) throw Error("private path");
            const row = { ...args, id: args.sourceMessageId, name: args.originalName, sizeBytes: 12, archivedAtMs: 123 };
            rows.push(row);
            return row;
          }
          return null;
        };
      }, kind);
      await page.addScriptTag({ content: outputFiles[0].text });
      await page.waitForFunction(() => window.__maamAppMounted);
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
      assert.deepEqual(await page.evaluate(() => [...window.calls, ...window.actions]), []);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
