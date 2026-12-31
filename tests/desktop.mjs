import { setupDesktop } from "./desktop-fixture.mjs";
import { mkdirSync } from "node:fs";
const shots = process.env.MUSE_SHOTS || "../board-shots";
mkdirSync(shots, { recursive: true });
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1360, height: 860 } });
page.setDefaultTimeout(process.env.CI ? 10000 : 3000);
try {
  page.on("pageerror", (e) => console.error(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (url.host !== "mock.local" || file.includes("..")) return route.abort();
    try {
      return route.fulfill({
        body: readFileSync("dist/" + file),
        contentType: file.endsWith("html")
          ? "text/html"
          : file.endsWith("js")
            ? "application/javascript"
            : file.endsWith(".css")
              ? "text/css"
              : file.endsWith("webp")
                ? "image/webp"
                : file.endsWith("png")
                  ? "image/png"
                  : "image/svg+xml",
      });
    } catch {
      return route.abort();
    }
  });
  await setupDesktop(page);
  const click = async (name) =>
    page
      .locator(".mb-panel")
      .getByRole("button", { name, exact: true })
      .click();
  const board = () => page.waitForSelector(".mb-panel");
  await page.goto("https://mock.local/");
  await board();
  await page.waitForTimeout(400);
  if (process.env.TEST_REVIEW) await testReview(page, click);
  else await testDesktop(page, click, board);
} catch (e) {
  console.log((await page.locator("body").innerText()).slice(0, 360));
  throw e;
} finally {
  await browser.close();
}

async function testDesktop(page, click, board) {
  assert.ok(
    await page.locator(".mb-brand img").evaluate((i) => i.naturalWidth > 0),
  );
  if (process.env.BOARD_PLATFORM === "windows") {
    await click("最小化");
    await click("最大化或还原");
    await click("关闭窗口");
    assert.deepEqual(await page.evaluate(() => window.actions), [
      "minimize",
      "toggle_maximize",
      "close",
    ]);
    await page.setViewportSize({ width: 760, height: 520 });
    await page.screenshot({ path: shots + "/win.png" });
    await page.setViewportSize({ width: 1360, height: 860 });
  }
  // Classic navigation must preserve the same queue owner across page changes.
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__, original = api.invoke;
    window.studioRequests = [];
    api.invoke = async (cmd, args) => {
      if (cmd === "board_workspace" && args.action === "studio_create") {
        window.studioRequests.push(args.args.requestId);
        return { ...args.args, id: args.args.requestId, accountId: "row-0", status: "done", assetIds: ["example"] };
      }
      if (cmd === "board_workspace" && args.action === "asset_list") return [];
      return original(cmd, args);
    };
  });
  const nav = name => page.locator(".mb-nav").getByRole("button", {name, exact: true}).click();
  await nav("创作台");
  await page.locator(".st-prompt").fill("模拟后台派发");
  await click("加入队列");
  await page.getByText("切换页面后，本批次会继续派发。").waitFor();
  await nav("素材库");
  await page.waitForFunction(() => window.studioRequests.length === 1, undefined, {timeout: 6000});
  await nav("创作台");
  await click("创作");
  await page.locator(".st-prompt").fill("模拟离开时暂停");
  await click("加入队列");
  await page.getByLabel("离开创作台时暂停").check();
  await nav("素材库");
  await nav("创作台");
  await page.getByRole("button", {name:"继续排队"}).waitFor();
  assert.equal(await page.evaluate(() => window.studioRequests.length), 1);
  await click("继续排队");
  await page.waitForFunction(() => window.studioRequests.length === 2, undefined, {timeout: 6000});
  assert.equal(await page.evaluate(() => new Set(window.studioRequests).size), 2);
  await nav("任务工作台");
  await click("深色模式");
  await click("浅色模式");
  const checkIcons = async () => {
    for (const [label, icon] of [["账号管理", "users-round"], ["员工", "contact"]]) {
      await page.locator(`.mb-links [aria-label="${label}"] .lucide-${icon}`).waitFor();
    }
  };
  await checkIcons();
  await click("切换侧栏");
  await checkIcons();
  await click("切换侧栏");
  await page.setViewportSize({ width: 760, height: 800 });
  await checkIcons();
  await page.setViewportSize({ width: 1360, height: 860 });
  await click("账号管理");
  const toggle = page.getByRole("switch", { name: "使用浏览器" });
  await page.locator(".mb-row").first().click();
  assert.equal(await toggle.isChecked(), false);
  await toggle.click();
  await click("取消");
  assert.equal(await page.evaluate(() => window.approvalWrites?.length ?? 0), 0);
  assert.equal(await toggle.isChecked(), false);
  await toggle.click();
  await click("确认开启");
  await page.waitForSelector(".mb-approval-toggle input:checked");
  assert.equal(await toggle.isChecked(), true);
  await page.getByText("本页已点击 2 次").waitFor();
  const simple = page.getByRole("switch", { name: "脚本模式 · 四种按钮" });
  await simple.click();
  const grant = page.getByRole("dialog");
  await grant.getByRole("button", { name: "取消" }).waitFor();
  assert.match(await grant.innerText(), /Muse 1[\s\S]*当前及后续[\s\S]*上传/);
  assert.equal(await grant.locator(":focus").innerText(), "取消");
  await page.keyboard.press("Enter");
  await grant.waitFor({ state: "hidden" });
  assert.equal(await simple.isChecked(), false);
  assert.equal(await page.evaluate(() => window.approvalWrites.length), 1);
  await simple.click();
  await click("确认开启");
  await toggle.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.approvalWrites.map(w => [w.uuid, w.kind])),
    [["row-0", "browser"], ["row-0", "simple"]]);
  assert.equal(await simple.isChecked(), true);
  await page.locator(".mb-row").nth(1).click();
  assert.equal(await simple.isChecked(), false);
  await page.locator(".mb-row").first().click();
  await simple.click();
  await toggle.waitFor();
  await page.getByText("运行中的分项：使用浏览器").waitFor();
  assert.equal(await toggle.isChecked(), true);
  await page.locator(".mb-row").nth(1).click();
  assert.equal(await page.locator(".mb-review-status").count(), 0);
  assert.equal(await toggle.isChecked(), false);
  await page.locator(".mb-row").first().click();
  assert.equal(await toggle.isChecked(), true);
  await toggle.click();
  await page.waitForSelector(".mb-approval-toggle input:checked", {
    state: "detached",
  });
  await click("账号设置");
  await page.waitForSelector("#modal-alias-input");
  await page.keyboard.press("Escape");
  await board();
  await click("任务工作台");
  await click("新建任务");
  for (let i = 0; i < 5; i++)
    await page
      .locator(".mb-fields textarea")
      .nth(i)
      .fill("Task " + i);
  await page.waitForTimeout(250);
  await page.screenshot({ path: shots + "/batch.png" });
  await page.getByRole("button", { name: "核对任务 (5)" }).click();
  assert.equal(
    await page.locator(".mb-fields").evaluate((el) => el.scrollTop),
    0,
  );
  await page.getByRole("button", { name: "确认派发" }).click();
  await page.waitForFunction(() => window.calls.length === 5);
  const calls = await page.evaluate(() => window.calls);
  assert.equal(new Set(calls.map(c => c.boardReceipt.requestId)).size, 5);
  for (const call of calls) assert.equal(call.boardReceipt.original, call.content);
  assert.deepEqual(
    calls.map(({boardReceipt, ...request}) => request),
    Array.from({ length: 5 }, (_, i) => ({
      providerId: "muse",
      uuid: "row-" + i,
      content: "Task " + i,
      boardContext: ["", "", ""],
    })),
  );
  await page.waitForFunction(
    () => document.querySelectorAll("[data-phase=running]").length === 5,
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector(".mb-panel", { state: "detached" });
  await page.keyboard.press(
    process.env.BOARD_PLATFORM === "windows"
      ? "Control+Shift+j"
      : "Meta+Shift+j",
  );
  await page.waitForSelector(".mb-panel");
  await click("添加账号");
  await page.waitForSelector("#modal-alias-input");
  assert.equal(await page.locator("#modal-cookie-import-input").count(), 0);
  await page.waitForTimeout(450);
  await page.screenshot({ path: shots + "/add.png" });
  await page.keyboard.press("Escape");
  await board();
  await click("应用设置");
  await page.waitForSelector(".settings-modal-card");
  await page.waitForTimeout(400);
  await page.screenshot({ path: shots + "/settings.png" });
  const tab = id => page.locator(`[data-settings-tab="${id}"]`);
  await tab("general").focus();
  for (const [key, id] of [["ArrowDown", "appearance"], ["End", "network"], ["Home", "general"]]) {
    await page.keyboard.press(key);
    assert.equal(await page.locator('.settings-nav-item[tabindex="0"]:focus').getAttribute("data-settings-tab"), id);
    assert.equal(await page.locator("#settings-panel").getAttribute("aria-labelledby"), `settings-tab-${id}`);
  }
  await page.keyboard.press("Tab");
  assert.equal(await page.locator("#settings-panel :focus").count(), 1);
  await page.evaluate(() => { window.confirms = 0; window.confirm = () => { window.confirms++; return false; }; });
  await page.click("#modal-pick-download-directory");
  await page.click("#settings-close-x-btn");
  assert.equal(await page.evaluate(() => window.confirms), 1);
  await tab("integrations").click();
  await page.fill("#modal-bridge-port-input", "80");
  await tab("general").click();
  await page.click("#modal-confirm-btn");
  assert.equal(await page.locator("#modal-bridge-port-input:focus").count(), 1);
  assert.deepEqual(await page.evaluate(() => window.settingsWrites), []);
  await page.fill("#modal-bridge-port-input", "19700");
  await page.evaluate(() => { window.failBridge = true; });
  await page.click("#modal-confirm-btn");
  await page.locator("#modal-error-box").filter({ hasText: /已保存.*下载目录.*未保存.*浏览器伴侣/ }).waitFor();
  await page.evaluate(() => { window.failBridge = false; });
  await page.click("#modal-confirm-btn");
  await board();
  assert.deepEqual(await page.evaluate(() => window.settingsWrites), ["update_app_settings", "update_browser_bridge_config", "update_browser_bridge_config"]);
  assert.equal(await page.evaluate(() => window.confirms), 1);
  await click("账号管理");
  await page.locator(".mb-row").first().click();
  await click("打开 Muse 网页");
  await page.waitForFunction(
    () => window.actions.at(-1)?.cmd === "switch_account",
  );
  assert.deepEqual(await page.evaluate(() => window.actions.slice(-2)), [
    {
      cmd: "set_account_lightweight_chat",
      args: { providerId: "muse", uuid: "row-0", enabled: false },
    },
    { cmd: "switch_account", args: { providerId: "muse", uuid: "row-0" } },
  ]);
  console.log("FULL UI PASS");
}
async function testReview(page, click) {
  await page.waitForFunction(
    () => window.listeners["notification-open-target"],
  );
  await click("1 待审批");
  await page.getByRole("button", { name: "前往审批", exact: true }).waitFor();
  assert.match(await page.locator(".mb-footer").innerText(), /0 运行中/);
  await page.screenshot({ path: shots + "/review-queue.png" });
  const notify = (kind, uuid, messageId, approvalId) =>
    page.evaluate(
      ({ kind, uuid, messageId, approvalId }) => {
        window.listeners["notification-open-target"]({
          payload: { kind, providerId: "muse", accountUuid: uuid, messageId, approvalId },
        });
      },
      { kind, uuid, messageId, approvalId },
    );
  await notify("muse-direct-review", "row-1");
  await page.waitForFunction(
    () => window.actions.at(-1)?.cmd === "switch_account",
  );
  assert.deepEqual(await page.evaluate(() => window.actions.slice(-2)), [
    {
      cmd: "set_account_lightweight_chat",
      args: { providerId: "muse", uuid: "row-1", enabled: true },
    },
    { cmd: "switch_account", args: { providerId: "muse", uuid: "row-1" } },
  ]);
  await page.evaluate(() => {
    window.actions = [];
    const raw = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) =>
      cmd === "muse_review_status" && args.uuid === "row-2"
        ? Promise.resolve(["manualPayment", 0])
        : raw(cmd, args);
  });
  // Another pending message in the active topic must not capture a historical click.
  await page.locator("#direct-search-toggle-btn").click();
  await page.locator("#direct-search-input").fill("no-match");
  const input = page.locator("#cue-direct-input");
  const blockedByDraft = async () => {
    await page.evaluate(() => {
      window.actions = [];
      window.observed = [];
    });
    const dialog = page.waitForEvent("dialog").then((item) => item.dismiss());
    await Promise.all([
      dialog,
      notify("muse-direct-review", "row-1", "earlier-review", "approval-b"),
    ]);
    assert.deepEqual(await page.evaluate(() => window.actions), []);
    assert.deepEqual(await page.evaluate(() => window.observed), []);
  };
  await input.waitFor();
  await input.evaluate((el) => {
    el.value = "仅输入框中的草稿";
  });
  await blockedByDraft();
  assert.equal(await input.inputValue(), "仅输入框中的草稿");
  await input.evaluate((el) => {
    el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await input.fill("已记录但输入框已清的草稿");
  await input.evaluate((el) => {
    el.value = "";
  });
  await blockedByDraft();
  await input.evaluate((el) => {
    el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#direct-file-input").setInputFiles({
    name: "sticky.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("keep"),
  });
  await page.locator(".composer-attach-file-name").filter({ hasText: "sticky.txt" }).waitFor();
  await blockedByDraft();
  await input.fill("当前草稿");
  const switchTopic = async id => {
    await page.locator("#direct-topics-toggle-btn").click();
    await page.locator(`[data-switch-topic-id="${id}"]`).click();
    await page.waitForFunction(id => window.actions.at(-1)?.args.topicId === id, id);
    await page.locator("#cue-direct-new-topic-btn:enabled").waitFor();
  };
  await switchTopic("earlier");
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.locator(".composer-attach-tray").count(), 0);
  await input.fill("另一条草稿");
  await switchTopic("current");
  assert.equal(await input.inputValue(), "当前草稿");
  await page.locator(".composer-attach-file-name").filter({ hasText: "sticky.txt" }).waitFor();
  await input.fill("");
  await page.evaluate(() => { window.actions = []; });
  await page.locator('[data-remove-attach-idx="0"]').click();
  await page.locator(".composer-attach-tray").waitFor({ state: "detached" });
  await notify("muse-direct-review", "row-1", "earlier-review", "approval-b");
  await page.waitForFunction(() => window.actions.at(-1)?.cmd === "switch_account");
  assert.deepEqual(await page.evaluate(() => window.actions), [
    { cmd: "switch_direct_chat_topic", args: { providerId: "muse", uuid: "row-1", topicId: "earlier" } },
    { cmd: "switch_account", args: { providerId: "muse", uuid: "row-1" } },
  ]);
  await page.locator('[data-msg-id="earlier-review"] .direct-approval-card').waitFor();
  await page.evaluate(() => { window.actions = []; });
  for (const id of ["resolved", "earlier-review"]) {
    const expired = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
    await Promise.all([expired, notify("muse-direct-review", "row-1", id, "approval-a")]);
    assert.deepEqual(await page.evaluate(() => window.actions), []);
  }
  await notify("muse-web-review", "row-2");
  await page.waitForFunction(
    () => window.actions.at(-1)?.cmd === "switch_account",
  );
  assert.deepEqual(await page.evaluate(() => window.actions), [
    {
      cmd: "set_account_lightweight_chat",
      args: { providerId: "muse", uuid: "row-2", enabled: false },
    },
    { cmd: "switch_account", args: { providerId: "muse", uuid: "row-2" } },
  ]);
  const stale = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
  await Promise.all([stale, notify("muse-web-review", "row-3")]);
  assert.equal(await page.evaluate(() => window.actions.length), 2);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await notify("workspace", null);
  await page.getByRole("heading", {name:"任务中心"}).waitFor();
  assert.equal(await page.evaluate(() => window.actions.length), 2);
  console.log(
    "Review count, notification routing and stale notification passed",
  );
}
