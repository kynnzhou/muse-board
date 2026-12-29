import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

test("task recovery, independent approval and download use separate commands", async t => {
  const { outputFiles } = await build({
    stdin: { contents: 'import {createRoot} from "react-dom/client"; import "./src/board/board.css"; import {TaskCenter} from "./src/board/TaskCenter"; createRoot(document.querySelector(".mb-panel")).render(<TaskCenter />);',
      loader: "tsx", resolveDir: process.cwd() },
    jsx: "automatic", bundle: true, write: false, outdir: "out", loader: { ".webp": "dataurl" },
  });
  const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div class="mb-panel"></div>' }));
  await page.goto("https://board.invalid/");
  await page.evaluate(() => {
    const base = { accountId: "account", kind: "direct", status: "needs_review", createdAt: 1, prompt: "test" };
    const items = [
      { ...base, id: "a", code: "T1" }, { ...base, id: "b", code: "T2" },
      { ...base, id: "c", code: "T3", kind: "isolated", isolated: true, topicId: "sid-c", status: "waiting_approval",
        approval: { approvalId: "c-only", summary: "confirm", options: [{ label: "仅允许一次", decision: "once" }, { label: "永久允许", decision: "allow_always" }] } },
      { ...base, id: "d", code: "T4", kind: "video", downloadPending: [2], studioProtocol: true },
    ];
    window.writes = [];
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, { action, args }) => {
      if (cmd !== "board_workspace") throw Error(cmd);
      if (action === "task_list") return structuredClone(items);
      window.writes.push({ action, args });
      const task = items.find(t => t.id === args.id);
      if (action === "task_rerun") {
        const next = { ...base, code: "T5", id: "child", status: "submitted", parentId: task.id };
        items.push(next);
        return next;
      }
      task.status = args.status || "done";
      if (args.content) task.result = { content: args.content };
      return task;
    }};
  });
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const btn = name => page.getByRole("button", { name, exact: true });
  const select = code => page.locator(".tc-list button").filter({ hasText: code }).click();
  const writes = () => page.evaluate(() => window.writes);
  await page.getByLabel("补录任务结果").fill(" original response ");
  await btn("补录并完成").click();
  await page.getByText("original response").waitFor();
  assert.deepEqual(await writes(), [{ action: "task_resolve", args: { id: "a", status: "done", content: "original response" } }]);
  await select("T3");
  assert.equal(await btn("永久允许").count(), 0);
  await btn("仅允许一次").click();
  assert.deepEqual((await writes()).at(-1), { action: "task_isolated_approve", args: { id: "c", approvalId: "c-only", decision: "once" } });
  await select("T4");
  assert.equal(await btn("核对后重发").count(), 0);
  await btn("仅重试下载").click();
  assert.deepEqual((await writes()).at(-1), { action: "studio_redownload", args: { id: "d" } });
  await select("T2");
  await btn("核对后重发").click();
  assert.equal((await writes()).length, 3);
  await btn("已核对，确认重发").click();
  await page.locator(".tc-detail header").getByText(/T5/).waitFor();
  const last = (await writes()).slice(3);
  assert.deepEqual(last.map(c => c.action), ["task_resolve", "task_rerun"]);
  assert.equal(last[0].args.status, "failed");
  assert.ok(last[1].args.requestId);
});

test("Board holds the original approval during takeover and independent submission", async t => {
  const { outputFiles } = await build({
    stdin: { contents: `import {createRoot} from "react-dom/client";
       import {Board} from "./src/board/Board";
       import {BoardQueue} from "./src/board/queue";
       const queue = new BoardQueue({send: () => { throw Error("unexpected direct send"); }});
       queue.update({ accounts: [{ alias:"Alpha", providerId:"muse", uuid:"a", authState:"authenticated" }],
         cueDirectChats: [{providerId:"muse",accountUuid:"a",activeTopicId:"A",messages:[{
           role:"assistant",id:"original",content:"private A",status:"waiting_approval",createdAtMs:1,
           pendingApproval:{provider:"muse",approvalId:"approval-A",conversationId:"session-A"}
         }]}] });
       createRoot(document.getElementById("board")).render(<Board open queue={queue} entry={{account:"a"}}
         visit={async (id,web) => window.visits.push([id,web])} add={()=>{}} close={()=>{}} />);`,
      loader: "tsx", resolveDir: process.cwd() },
    jsx: "automatic", bundle: true, write: false, outdir: "out", loader: { ".webp": "dataurl", ".png": "dataurl" },
  });
  const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(5500);
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="board"></div>' }));
  await page.goto("https://board.invalid/");
  await page.evaluate(() => {
    const policy = { paused: false, limit: 5, perAccount: 1, proxyFailures: [], modes: {} };
    window.visits = [];
    window.sent = [];
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, { action, args }) => {
      if (cmd !== "board_workspace") throw Error(cmd);
      if (action === "task_reservations") return { accounts: [], running: 0 };
      if (action === "task_schedule") {
        if (args.setting === "mode") {
          if (args.value === "resume") delete policy.modes.a;
          else policy.modes.a = args.value;
        } else if (args.setting) policy[args.setting] = args.value;
        return structuredClone(policy);
      }
      if (action === "task_isolated") { window.sent.push(args); return {}; }
      if (action === "task_list") return [];
      throw Error(action);
    }};
  });
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const click = name => page.getByRole("button", { name, exact: true }).click();
  await page.getByLabel("每账号话题上限").selectOption("2");
  await page.getByLabel("独立话题任务").waitFor();
  await click("当前任务结束后接管");
  await page.getByRole("button", { name: "退出接管并恢复派发" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.visits), []);
  assert.equal(await page.getByLabel("独立话题任务").count(), 0);
  await click("退出接管并恢复派发");
  await click("立即接管");
  assert.deepEqual(await page.evaluate(() => window.visits), [["a", true]]);
  await click("退出接管并恢复派发");
  await page.getByLabel("独立话题任务").fill("B only");
  await click("派发独立话题");
  await page.getByRole("heading", { name: "任务中心" }).waitFor();
  const [second] = await page.evaluate(() => window.sent);
  assert.ok(second.requestId);
  assert.deepEqual(second, { accountId: "a", sourceMessageId: "original", prompt: "B only", requestId: second.requestId });
});
