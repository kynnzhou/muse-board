import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Render just the three pages with an in-memory bridge and an isolated browser profile.
const { outputFiles } = await build({
  stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import { createRoot } from "react-dom/client";
    import { setLanguage } from "./src/i18n";
    import "./src/board/board.css";
    import { Employees } from "./src/board/Employees";
    import { Studio } from "./src/board/Studio";
    import { Assets } from "./src/board/Assets";
    import { queueKey, makeBatch } from "./src/board/studioQueue";
    const accounts = [{ uuid: "local", alias: "Demo" }];
    const employee = { id: "e", handle: "writer", name: "Writer", revision: 1, avatar: 0,
      accountId: "local", updatedAt: 1, files: { "IDENTITY.md": "Example" } };
    const image = { id: "image1", name: "demo.png", sizeBytes: 10, archivedAtMs: 1, mimeType: "image/png",
      sourceKind: "direct", sourceId: "direct:muse:local:topic", sourceMessageId: "msg", taskId: "art" };
    const video = { ...image, id: "video1", name: "demo.mp4", mimeType: "video/mp4", taskId: "clip", sourceKind: "studio" };
    const approval = { approvalId: "approval", summary: "Muse 请求授权确认", options: [
      { label: "允许一次", decision: "allow_once" }, { label: "拒绝", decision: "deny" }] };
    const batch = makeBatch([{ line: 1, kind: "image", prompt: "Sketch", referenceIds: [], repeat: 4 }], "Sample", ["local"]);
    Object.assign(batch.jobs[0], { status: "failed", error: "提交前失败 · 指定账号繁忙，请稍后再试" });
    Object.assign(batch.jobs[1], { status: "submitting" });
    Object.assign(batch.jobs[2], { status: "download_pending", taskId: "retry", error: "原件下载或校验失败，可仅重新下载，不会再次生成" });
    Object.assign(batch.jobs[3], { status: "waiting_approval", taskId: "approve", approval });
    localStorage.setItem(queueKey, JSON.stringify([batch]));
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, { action, args }) => {
      if (cmd !== "board_workspace") throw Error(cmd);
      switch (action) {
        case "employee_list": return [employee];
        case "employee_update": throw Error("员工档案版本冲突，请刷新后重试");
        case "employee_snapshots": throw "找不到该员工的快照";
        case "employee_remote_status": return { pending: true, automatic: true, reason: "quota",
          error: "写入 USER.md 失败: 请重新登录 Muse 账号" };
        case "employee_import": throw Error("ZIP 缺少 employee.json");
        case "asset_list": return args.trashed ? [] : [image, video];
        case "asset_preview": throw Error("原件校验失败");
        case "asset_open": throw Error("不支持直接打开此文件类型");
        case "asset_trash": return true;
        case "task_get": return args.id === "approve"
          ? { id: "approve", accountId: "local", status: "waiting_approval", approval }
          : { id: "clip", accountId: "local", status: "done", assetIds: [video.id] };
        case "studio_approve": window.decision = args.decision; return { id: "approve", accountId: "local", status: "cancelled" };
        default: throw Error(action);
      }
    }};
    const root = createRoot(document.getElementById("root"));
    window.show = (screen, locale) => {
      setLanguage(locale);
      root.render(screen === "employees" ? <Employees accounts={accounts} dispatch={async () => {}} />
        : screen === "studio" ? <Studio accounts={accounts} /> : <Assets />);
    };
  ` },
  jsx: "automatic", bundle: true, write: false, outdir: "out", loader: { ".webp": "dataurl" },
});

test("Employees, Studio and Assets render English and switch languages in place", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    channel: process.env.CHROME_PATH ? undefined : "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root" class="mb-panel" style="grid-template-columns:0 1fr 0;grid-template-rows:1fr"></div>' }) : route.abort());
  await page.goto("https://example.invalid/");
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const show = (screen, locale = "en") => page.evaluate(args => window.show(...args), [screen, locale]);
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const see = value => page.getByText(value, { exact: true }).first().waitFor();
  async function english() {
    const content = await page.locator("body").evaluate(body => [body.textContent,
      ...Array.from(body.querySelectorAll("[aria-label],[placeholder],[title],[alt]"), el =>
        ["aria-label", "placeholder", "title", "alt"].map(key => el.getAttribute(key)).join(" "))].join("\n"));
    assert.doesNotMatch(content, /\p{Script=Han}/u);
  }

  await show("employees");
  await click("Edit employee");
  await click("Save profile");
  await see("Employee profile version conflict. Refresh and try again.");
  await english();
  await show("employees", "zh-CN");
  await see("员工档案版本冲突，请刷新后重试");
  await show("employees");
  await click("Close employee dialog");
  await click("Remote profile");
  await see("Failed to write USER.md. Sign in to Muse again.");
  await english();
  await click("Close employee dialog");
  await click("Snapshots");
  await see("Snapshot not found for this employee.");
  await click("Close employee dialog");
  await click("Export ZIP");
  await see("Export this local profile and 1 file. Keep this archive private.");
  await english();
  await click("Close employee dialog");
  await click("Import ZIP");
  await page.getByLabel("Employee ZIP").setInputFiles({ name: "test.zip", mimeType: "application/zip", buffer: Buffer.from("test") });
  await click("Confirm import");
  await see("The ZIP is missing employee.json.");
  await english();
  await click("Close employee dialog");

  await show("studio");
  await see("Enter a prompt.");
  await click("Save draft");
  await see("Draft saved locally.");
  await english();
  await page.getByLabel("Prompt", { exact: true }).fill("请填写提示词");
  await show("studio", "zh-CN");
  await see("创作工作台");
  await show("studio");
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "请填写提示词");
  await click("Batch");
  const raw = page.getByLabel("Batch prompts");
  await raw.fill('prompt,kind\n"broken');
  await click("Parse text");
  await see("Unclosed CSV quote on line 2.");
  await raw.fill("prompt,repeat\nSketch,7");
  await click("Parse text");
  await see("Enter a whole number from 1 to 4 for repetitions.");
  await english();
  await page.setViewportSize({ width: 360, height: 760 });
  assert.ok(await page.locator(".st-scroll").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.setViewportSize({ width: 1280, height: 800 });
  await show("studio", "zh-CN");
  await see("重复次数为 1–4 的整数");
  await show("studio");
  await page.getByLabel("Row 2 repetitions").fill("1");
  assert.equal(await page.getByLabel("Row 2 prompt").inputValue(), "Sketch");
  await click("Queue");
  await see("Failed before submission · The selected account is busy. Try again later.");
  await see("Submission interrupted. Check the task history.");
  await see("Pending download");
  await see("Awaiting approval");
  await english();
  await click("Allow once");
  await see("Cancelled");
  assert.equal(await page.evaluate(() => window.decision), "allow_once");
  await click("Assets and results");
  await click("Select image");
  await see("Confirm selection");
  await english();
  await click("Cancel selection");
  await click("Extend video");
  await page.getByLabel("Extension method").selectOption("target");
  await see("The target duration must exceed the original duration.");
  await english();

  await show("assets");
  const first = page.getByRole("listitem").first();
  await first.getByRole("button", { name: "Preview" }).click();
  await see("Preview unavailable. Open the original instead.");
  await first.getByRole("button", { name: "Open original" }).click();
  await see("This file type cannot be opened directly.");
  await click("Use as reference");
  await see("1 reference selected. Open Studio to review the draft before submitting.");
  await english();
  await show("assets", "zh-CN");
  await see("已选 1 张参考图。打开创作台核对草稿后再提交。");
  await show("assets");
  await first.getByRole("button", { name: "Move to trash" }).click();
  await see("Moved to trash. You can restore it at any time.");
  await click("Trash");
  await see("No matching assets.");
  await english();
  assert.deepEqual(errors, []);
});
