import { mkdirSync } from "node:fs";
const shots = process.env.MUSE_SHOTS || "../board-shots";
mkdirSync(shots, { recursive: true });
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(
    "file://" + resolve(process.env.BOARD_DEMO || "../demo.html"),
  );
  await page.waitForSelector(".mb-row");
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width > 1100 ? 900 : 800 });
    const overflow = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          ".mb-panel,.mb-scroll,.mb-toolbar,.mb-row,.mb-heading,.mb-panel footer",
        ),
      )
        .filter((el) => el.scrollWidth > el.clientWidth + 2)
        .map((el) => el.className),
    );
    assert.deepEqual(overflow, [], String(width));
    await page.waitForTimeout(220);
    await page.screenshot({ path: shots + "/shot" + width + ".png" });
  }
  const click = async (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const row = page.locator(".mb-row").first();
  const drawer = page.locator('.mb-detail[role="dialog"]');
  await row.press("Enter");
  await drawer.locator(".mb-detail-head button:focus").waitFor();
  for (const key of ["Shift+Tab", "Tab", "Tab"]) {
    await page.keyboard.press(key);
    assert.equal(await drawer.locator(":focus").count(), 1);
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector(".mb-row:focus");
  assert.ok(await row.evaluate(el => el === document.activeElement));
  for (const close of ["收起详情", "切换详情"]) {
    await row.press("Enter");
    await drawer.waitFor();
    await page.setViewportSize({ width: 1200, height: 800 });
    await drawer.waitFor({ state: "detached" });
    await click(close);
    await page.setViewportSize({ width: 1050, height: 800 });
    await row.focus();
    assert.equal(await page.locator(".mb-detail,.mb-scrim").count(), 0);
  }
  await page.setViewportSize({ width: 320, height: 800 });
  await page.locator(".mb-row").last().click();
  await page.getByLabel("文档编辑 的任务").fill("窄屏任务");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await page.waitForSelector(".mb-row");
  await page.mouse.move(700, 100);
  await click("深色模式");
  await page.mouse.move(700, 100);
  await page.waitForTimeout(300);
  await page.waitForTimeout(220);
  await page.screenshot({ path: shots + "/dark.png" });
  await click("浅色模式");
  await click("列表视图");
  await page.screenshot({ path: shots + "/list.png" });
  await click("网格视图");
  await click("新建任务");
  const fields = page.locator(".mb-fields textarea");
  await fields.first().fill("检查第一项");
  await fields.last().fill("检查第二项");
  await click("核对任务 (2)");
  await click("返回修改");
  assert.equal(await fields.first().inputValue(), "检查第一项");
  await click("关闭任务编辑");
  await page.getByLabel("并发上限").selectOption("2");
  await click("新建任务 · 2");
  await click("核对任务 (2)");
  await click("确认派发");
  await page.waitForSelector('[data-phase="queued"]');
  assert.equal(await page.locator('[data-phase="queued"]').count(), 2);
  await click("撤回");
  await page.getByLabel("并发上限").selectOption("5");
  await page.waitForSelector('[data-phase="queued"]', { state: "detached" });
  assert.equal(
    await page.locator("textarea").first().inputValue(),
    "检查第一项",
  );
  await click("添加账号");
  assert.equal(await page.locator(".mb-row").count(), 6);
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("no-user");
  assert.equal(await page.locator(".mb-row").count(), 0);
  await page.getByLabel("搜索账号或任务").fill("产品策划");
  assert.equal(await page.locator(".mb-row").count(), 1);
  await page.reload();
  await click("账号管理");
  await page.locator(".mb-row").filter({ hasText: "视频制作" }).click();
  await page.getByRole("switch", {name:"脚本模式 · 四种按钮"}).click();
  await page.getByRole("button", { name: "确认开启" }).click();
  await page.waitForSelector('.mb-approval-toggle input:checked');
  await page.getByText(/已模拟点击/).first().waitFor();
  await page.mouse.move(700, 100);
  await page.waitForTimeout(350);
  await page.locator(".mb-detail-body").evaluate(el => el.scrollTop = 0);
  await page.screenshot({path:shots+"/approval.png"});
  await page.reload();
  await click("五账号试跑");
  assert.equal(await fields.count(), 5);
  for (let i = 0; i < 5; i++) await fields.nth(i).fill("试跑任务 " + i);
  await click("核对任务 (5)");
  await click("确认派发");
  await page.waitForFunction(
    () => document.querySelectorAll("[data-phase=running]").length === 5,
  );
  await page.waitForFunction(
    () => document.querySelectorAll("[data-phase=done]").length === 5,
    undefined,
    { timeout: 7500 },
  );
  assert.deepEqual(errors, []);
  console.log("interaction PASS");
} finally {
  await browser.close();
}
