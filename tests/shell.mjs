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
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page.setDefaultTimeout(3000);
try {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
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
  await setupDesktop(page, true);
  const click = async (name) =>
    page
      .locator(".mb-panel")
      .getByRole("button", { name, exact: true })
      .click();
  const board = () => page.waitForSelector(".mb-panel");
  await page.goto("http://mock.local/");
  await board();
  await click("账号管理");
  await page.locator(".mb-row").first().click();
  await click("打开 Muse 网页");
  await page.waitForSelector(".wx-stage-webview");
  await page.mouse.move(780, 350);
  await page.waitForTimeout(400);
  const snap = async (name) => {
    await page.evaluate(() => {
      const stage = document.querySelector(".wx-stage-webview");
      if (!stage || stage.querySelector(".mock-webview")) return;
      const label = document.createElement("div");
      label.className = "mock-webview";
      label.style.cssText =
        "position:absolute;inset:55px 0 0;display:grid;place-items:center;background:var(--mb-bg);color:var(--mb-muted);font-size:13px;pointer-events:none";
      label.innerText = "Muse 网页区域  ·  本地模拟";
      stage.append(label);
    });
    await page.screenshot({ path: shots + "/" + name + ".png" });
  };
  await snap("session");
  const bar = await page.locator(".glass-topbar").boundingBox();
  const logo = await page.locator(".glass-topbar-brand-img").boundingBox();
  assert.equal(bar.height, 54);
  assert.ok(Math.abs(logo.y + logo.height / 2 - (bar.y + bar.height / 2)) <= 1);
  if ((process.env.BOARD_PLATFORM || "macos") === "macos") {
    const zoom = Number(process.env.BOARD_ZOOM || 100) / 100;
    const rightEdge = 28 * zoom + 2 * 20 + 14;
    assert.ok(logo.x * zoom - rightEdge >= 9.9, "Logo must clear native window buttons");
  } else {
    assert.equal(logo.x, 14);
  }
  assert.equal(await page.locator(".mb-session").count(), 5);
  const allText = await page.locator("body").innerText();
  assert.doesNotMatch(
    allText,
    /叠号|ldjx7|赞助|福利|抽奖|点击打开会话|号同IP/i,
  );
  for (const status of [
    "后台监听中",
    "本页已点击 2 次",
    "手动审批",
    "需人工核对",
    "需重新登录",
  ])
    assert.ok(allText.includes(status));
  assert.deepEqual(
    await page.evaluate(() => [...new Set(window.observed)].sort()),
    ["row-1", "row-2", "row-3"],
  );
  const legible = () =>
    page
      .locator(".mb-name-line b")
      .evaluateAll((nodes) =>
        nodes.every((n) => n.scrollWidth <= n.clientWidth + 1),
      );
  assert.ok(await legible());
  const layoutOK = async () =>
    page.waitForFunction(() => {
      const bounds = window.bounds;
      const left = document
        .querySelector(".wx-stage-webview")
        ?.getBoundingClientRect().left;
      const bottom = document
        .querySelector(".wx-stage-header")
        ?.getBoundingClientRect().bottom;
      return (
        bounds &&
        Math.abs(bounds.width - left - 1) < 1 &&
        Math.abs(bounds.topOffset - bottom) < 1
      );
    });
  await layoutOK();
  await page.locator(".mb-pane-toggle").click();
  await page.waitForFunction(() => window.bounds?.width < 5);
  await layoutOK();
  await page.locator(".mb-pane-toggle").click();
  await page.waitForFunction(() => window.bounds?.width > 200);
  await layoutOK();
  await page.locator("#desktop-search-input").focus();
  await page.evaluate(() => { window.report = "holdDraft"; });
  await page.waitForFunction(() => {
    const row = document.querySelector("[data-muse-watch]");
    return row?.innerText.includes("有未提交内容") && row.title.includes("保存草稿");
  }, null, { timeout: 8000 });
  await page.evaluate(() => {
    window.report = "paused";
  });
  await page.waitForFunction(
    () =>
      document.querySelector("[data-muse-watch]")?.innerText.includes("已暂停"),
    null,
    { timeout: 8000 },
  );
  assert.equal(
    await page.evaluate(() => document.activeElement.id),
    "desktop-search-input",
  );
  await page.evaluate(() => {
    window.report = "";
  });
  await page.waitForFunction(
    () =>
      document.querySelector("[data-muse-watch]")?.innerText.includes("监听中"),
    null,
    { timeout: 8000 },
  );
  await page.locator(".mb-groups summary").click();
  await page.locator('[data-account-group-filter="主力号"]').click();
  assert.equal(await page.locator(".mb-session").count(), 1);
  await page.locator(".mb-groups summary").click();
  await page.locator(".mb-groups button").first().click();
  assert.equal(await page.locator(".mb-session").count(), 5);
  await page.locator(".mb-session").first().hover();
  await page.locator(".mb-tools button[data-desktop-pin-id]").first().click();
  await page.locator(".mb-session.pinned").waitFor();
  await page.mouse.move(730, 350);
  await snap("session");
  await page.locator('[data-appearance-theme="dark"]').first().click();
  await page.waitForTimeout(200);
  await snap("session-dark");
  await page.locator('[data-appearance-theme="light"]').first().click();
  await page.locator(".mb-platforms summary").click();
  await snap("session-menu");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 760, height: 520 });
  await layoutOK();
  assert.ok(await legible());
  await snap("session-small");
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.locator('[data-switch-uuid="row-1"] .mb-session-main').click();
  await page.waitForFunction(() =>
    document.querySelector(".wx-stage-title")?.textContent.includes("文章002"),
  );
  await page.locator(".mb-shield").click();
  await board();
  await page.locator(".mb-detail .mb-person").getByText("文章002").waitFor();
  await click("会话中心");
  await page.locator(".mb-platforms summary").click();
  await page.locator('[data-chat-filter="all"]').click();
  const plus = page.locator("#desktop-quick-plus-btn");
  const menu = page.locator(".wx-plus-menu");
  const create = menu.getByText("发起多 AI 群聊", { exact: true });
  const dialog = page.locator(".group-modal-card");
  await plus.click();
  await page.locator("#desktop-quick-backdrop").click({ position: { x: 5, y: 30 } });
  await menu.waitFor({ state: "hidden" });
  for (const width of [760, 1360]) {
    await page.setViewportSize({ width, height: width === 760 ? 520 : 860 });
    await plus.click();
    // Real pointer clicks must reach the menu above its transparent backdrop.
    await create.click();
    await dialog.waitFor();
    assert.equal(await dialog.locator("[data-toggle-group-member]").count(), 4);
    if (width === 760) await dialog.locator("#modal-cancel-btn").click();
  }
  await dialog.locator("#modal-group-name-input").fill("开发组");
  for (let i = 0; i < 4; i++) {
    await dialog.locator(`[data-member-uuid="row-${i}"]`).click();
  }
  await snap("group-create");
  await dialog.locator("#modal-confirm-btn").click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator('[data-workflow-mode="commander"]').click();
  const commander = page.locator("#group-commander-select");
  await commander.selectOption("muse::row-1");
  assert.deepEqual(await page.locator("[data-relay-hops]").allTextContents(), ["1轮", "2轮", "3轮"]);
  await page.locator('[data-relay-hops="1"]').click();
  await page.locator('[data-relay-hops="1"].active').waitFor();
  await page.locator('[data-relay-hops="3"]').click();
  await page.locator('[data-relay-hops="3"].active').waitFor();
  assert.equal(await commander.inputValue(), "muse::row-1");
  const actions = await page.evaluate(() => window.actions);
  const groups = actions.filter((item) => item.cmd === "create_group_chat");
  assert.equal(groups.length, 1);
  assert.equal(groups[0].args.name, "开发组");
  assert.equal(groups[0].args.members.length, 4);
  assert.deepEqual(actions.at(-1).args.commander, { providerId: "muse", uuid: "row-1" });
  assert.equal(actions.at(-1).args.maxRelayHops, 3);
  await page.getByText(/最多返工 2 次/).first().waitFor();
  await snap("group-commander");
  await page.locator('[data-workflow-mode="a2a_relay"]').click();
  await page.locator('[data-relay-hops="5"]').click();
  await page.locator('[data-relay-hops="5"].active').waitFor();
  assert.deepEqual(errors, []);
  console.log("SHELL PASS");
} catch (e) {
  console.log((await page.locator("body").innerText()).slice(0, 360));
  throw e;
} finally {
  await browser.close();
}
