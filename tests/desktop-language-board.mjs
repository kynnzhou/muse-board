import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Use the real language switch and queue with an isolated, in-memory transport.
const { outputFiles } = await build({
  stdin: {
    contents: `import { createRoot } from "react-dom/client";
import { setLanguage } from "./src/i18n";
import { Board } from "./src/board/Board";
import { BoardQueue } from "./src/board/queue";
import { defaultPolicy } from "./src/board/taskScheduler";
const account = { providerId: "muse", uuid: "a", alias: "Alex", authState: "authenticated",
  museAutoApproval: { simple: true }, quotaDetail: { planValue: "已用 6%", planSubtext: "12 月 27 日重置" } };
const state = { accounts: window.firstUse ? [] : [account, { ...account, uuid: "b", alias: "Blair", quotaDetail: { planUsedPercent: 100 } }],
  cueDirectChats: [], stateVersion: 1 };
const queue = new BoardQueue({
  read: async () => { throw Error("offline"); },
  send: async (id, content, context, original) => {
    if (content.startsWith("Muse Board 请求。")) {
      const request = JSON.parse(content.slice(content.lastIndexOf("{")));
      const data = request.names ? { names: ["storyboard"] } : { body: "Skill body" };
      state.cueDirectChats = [{ providerId: "muse", accountUuid: id, messages: [
        { role: "user", content },
        { role: "assistant", id: request.id, status: "done", content: JSON.stringify({ id: request.id, ...data }) },
      ] }];
      state.stateVersion++;
    } else window.sent.push({ id, content, original });
    return state;
  },
});
queue.update(state);
window.sent = [];
window.__TAURI_INTERNALS__ = { invoke: async (cmd, {action}) => {
  if (cmd !== "board_workspace") throw Error(cmd);
  if (action === "task_schedule") return defaultPolicy();
  if (action === "employee_list") return [];
  if (action === "task_reservations") return { accounts: [], running: 0 };
  if (action === "task_list") return [{ id: "t", code: "T1", kind: "direct", prompt: "任务记录",
    result: { content: "已完成" }, status: "done", createdAt: 1700000000000 }];
  throw Error(action);
}};
const root = createRoot(document.getElementById("board"));
const review = async () => ["submitted", 2];
function render() {
  root.render(<Board open queue={queue} add={() => { state.accounts = [account]; state.stateVersion++; queue.update(state); }} close={() => {}} visit={async () => {}} windowAction={() => {}}
    updates={() => {}} updateLabel="发现新版本" approval={async () => {}} readReview={review} />);
}
window.switchLanguage = next => { setLanguage(next); render(); };
render();`,
    loader: "tsx", resolveDir: process.cwd(),
  },
  jsx: "automatic", bundle: true, write: false, outdir: "out",
  loader: { ".webp": "dataurl", ".png": "dataurl" },
});

test("Board switches languages without changing filters, assignments or task content", async t => {
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "msedge",
    executablePath: process.env.CHROME_PATH, headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.route("**/*", route => route.request().url() === "https://board.invalid/"
    ? route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="board"></div>' })
    : route.abort());
  await page.goto("https://board.invalid/");
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const change = lang => page.evaluate(next => window.switchLanguage(next), lang);
  const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
  const checkEnglish = async () => {
    const labels = await page.locator(".mb-panel").evaluate(el => [el.innerText,
      ...Array.from(el.querySelectorAll("[aria-label],[title],[placeholder]"),
        node => [node.ariaLabel, node.title, node.placeholder].join(" "))].join("\n"));
    assert.doesNotMatch(labels, /[一-龥]/);
  };
  await heading("Task Board");
  await page.getByText("Quota depleted. Refresh the quota.").waitFor();
  await checkEnglish();
  await page.getByRole("tab", { name: /Needs attention/ }).click();
  await change("zh-CN");
  await page.getByRole("tab", { name: /待处理/, selected: true }).waitFor();
  await change("en");
  await click("Show all");
  await click("Accounts");
  await page.getByText("Clicks on this page: 2").waitFor();
  await checkEnglish();

  await click("Team Center");
  await click("New skill");
  const dialog = page.locator(".team-dialog");
  await dialog.getByPlaceholder("e.g. Director or video-director").fill("storyboard");
  await dialog.locator("textarea").fill("Skill body");
  await change("zh-CN");
  await heading("新建资料");
  assert.equal(await dialog.locator("textarea").inputValue(), "Skill body");
  await change("en");
  await click("Save version");
  await click("Dispatch settings");
  await dialog.locator("select").selectOption("always");
  await click("Save settings");
  await dialog.waitFor({ state: "hidden" });
  await checkEnglish();
  await click("Read from Muse");
  await dialog.getByText("Full instructions").waitFor();
  await click("Confirm read-only request");
  await click("Select all");
  await click("Read and save locally");
  await dialog.getByText("Saved locally: 0, unchanged: 1").waitFor();
  await change("zh-CN");
  await dialog.getByText("已保存 0 份到本机，1 份与本机一致").waitFor();
  await change("en");
  await click("Close reference dialog");
  await click("Task Board");
  await page.getByLabel("Task for Alex", { exact: true }).fill("任务工作台");
  await click("Review current task");
  await page.getByText("Included by default").waitFor();
  const preview = await page.locator(".mb-assignment pre").textContent();
  assert.match(preview, /任务工作台[\s\S]*Skill body/);
  await change("zh-CN");
  await heading("核对 1 个账号的任务");
  assert.equal(await page.locator(".mb-assignment pre").textContent(), preview);
  await change("en");
  await click("Confirm dispatch");
  await page.waitForFunction(() => window.sent.length === 1);
  await page.getByText("Added to queue: 1").waitFor();
  await change("zh-CN");
  await page.getByText("1 项已加入队列").waitFor();
  await change("en");
  assert.deepEqual(await page.evaluate(() => window.sent), [{ id: "a", content: preview, original: "任务工作台" }]);

  await click("Task history");
  await heading("Task Center");
  await page.getByLabel("Task status", { exact: true }).selectOption("done");
  await page.getByLabel("Follow-up message").fill("下一步");
  await change("zh-CN");
  await heading("任务中心");
  assert.equal(await page.getByLabel("追问内容").inputValue(), "下一步");
  await change("en");
  await heading("Task Center");
  assert.equal(await page.getByLabel("Task status", { exact: true }).inputValue(), "done");
  const detail = page.getByRole("article", { name: "Task details" });
  assert.match(await detail.innerText(), /Completed[\s\S]*任务记录[\s\S]*已完成/);
  await click("Refresh status");
  await page.getByText(/Could not load the latest status/).waitFor();
  await change("zh-CN");
  await page.getByText(/无法读取最新状态/).waitFor();
  assert.deepEqual(errors, []);
});

test("First use, persisted dismissal and narrow navigation in both languages", async t => {
  const browser = await chromium.launch({channel:process.env.CHROME_PATH ? undefined : "msedge", executablePath:process.env.CHROME_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:320,height:680}});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.route("**/*", route => route.fulfill({contentType:"text/html",body:'<html lang="en" data-platform="windows"><body><div id="board"></div></body></html>'}));
  async function boot() {
    await page.goto("https://board.invalid/");
    await page.evaluate(() => window.firstUse = true);
    await page.addStyleTag({content:outputFiles.find(f => f.path.endsWith(".css")).text});
    await page.addScriptTag({content:outputFiles.find(f => f.path.endsWith(".js")).text});
    await page.evaluate(() => window.switchLanguage("en"));
  }
  await boot();
  assert.equal(await page.locator('.mb-guide section button').first().innerText(), 'Add Muse account');
  await page.getByRole("button", {name:"Hide guide"}).click();
  await page.locator('.mb-empty').getByRole('button', {name:'Add Muse account'}).waitFor();
  await boot();
  await page.getByRole("button", {name:"Getting started"}).click();
  await page.getByRole("button", {name:"Open Task history"}).waitFor();
  const checkWidth = async () => assert.deepEqual(await page.locator(".mb-top,.mb-footer,.mb-scroll,.mb-guide").evaluateAll(nodes =>
    nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => [n.className,n.scrollWidth,n.clientWidth])), []);
  await checkWidth();
  await page.evaluate(() => window.switchLanguage("zh-CN"));
  const guide = page.locator('.mb-guide section');
  await guide.getByText('添加 Muse 账号').click();
  await guide.getByText('新建任务').click();
  await page.locator('.mb-fields textarea').first().fill('首次派单');
  await page.getByRole('button', {name:/核对任务/}).click();
  await page.getByRole('button', {name:'确认派发'}).click();
  await page.waitForFunction(() => window.sent[0]?.content === '首次派单');
  await guide.getByText('打开员工').click();
  await page.locator('.emp-center').waitFor();
  await page.getByRole('combobox', {name:'主导航'}).selectOption('任务工作台');
  await page.getByRole('button', {name:'新手引导'}).click();
  await page.getByRole("button", {name:"打开任务记录"}).click();
  await page.getByRole("heading", {name:"任务中心"}).waitFor();
  await page.getByRole("combobox", {name:"主导航"}).selectOption("任务工作台");
  await page.getByRole("button", {name:"新手引导"}).waitFor();
  await checkWidth();
  assert.deepEqual(errors, []);
});
