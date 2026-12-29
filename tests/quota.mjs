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
  // Simulate packaged style restrictions. This used to stretch the inline-width div to 100%.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (url.host !== "mock.local" || file.includes("..")) return route.abort();
    try {
      return route.fulfill({
        body: readFileSync("dist/" + file),
        headers: {"Content-Security-Policy": "style-src 'self' 'unsafe-inline' 'nonce-dGVzdA=='"},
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
  const boardMeter = page.locator(".mb-detail .mb-meter");
  await boardMeter.waitFor();
  assert.deepEqual(await boardMeter.evaluate(el => {
    const box = el.getBoundingClientRect();
    return [box.width > 150, box.height, Math.round(el.querySelector('rect').getBoundingClientRect().width * 100 / box.width)];
  }), [true, 5, 6]);
  await click("打开 Muse 网页");
  await page.waitForSelector(".wx-stage-webview");
  await page.locator("#desktop-drawer-toggle-btn").click();
  const drawer = page.locator(".wx-detail-drawer");
  await drawer.waitFor();
  const ratio = (scope) => scope.evaluate(el => {
    const track = el.querySelector(".quota-bar-track");
    const fill = track.querySelector(".quota-bar-fill");
    return Math.round(100 * fill.getBoundingClientRect().width / track.getBoundingClientRect().width);
  });
  const ceo = page.locator('.mb-session[data-switch-uuid="row-0"]');
  const writer = page.locator('.mb-session[data-switch-uuid="row-1"]');
  const preview = page.locator("#wx-quota-hover-popover");
  const checkSelected = async (row, name, used) => {
    await row.locator('.mb-session-main[aria-current="true"]').waitFor();
    assert.equal(await page.locator('.wx-stage-title').innerText(), name);
    assert.equal(await drawer.locator('.wx-drawer-name').innerText(), name);
    assert.equal(await row.locator('.mb-usage').innerText(), '已用 ' + used + '%');
    assert.equal(await ratio(drawer), used);
  };
  await writer.locator('.mb-session-main').hover();
  await writer.locator('.mb-usage').hover();
  // The legacy popover opened after two seconds anywhere on a session row.
  await page.waitForTimeout(2250);
  await page.screenshot({path: shots + '/quota-hover.png'});
  assert.equal(await preview.isVisible(), false, 'Hovering another Muse must leave the list unobstructed');
  await checkSelected(ceo, 'CEO007', 6);
  for (const tool of ['[data-desktop-pin-id]', '[data-open-muse-board]']) {
    await writer.locator('.mb-tools ' + tool).click({trial: true});
  }
  await writer.locator('.mb-session-main').click();
  await checkSelected(writer, '文章002', 18);
  await ceo.locator('.mb-session-main').click();
  await checkSelected(ceo, 'CEO007', 6);
  let version = 1000;
  const change = async (used, extra = 0) => page.evaluate(async ({ used, extra, version }) => {
    const state = await window.__TAURI_INTERNALS__.invoke("get_manager_state");
    const account = state.accounts.find(a => a.uuid === state.activeAccount.uuid);
    account.quotaText = "已使用 " + used + "%";
    account.quotaPercent = 100 - used;
    account.quotaDetail = {
      planLabel: "免费版", planValue: account.quotaText, planUsedPercent: used,
      planSubtext: "12月31日重置", extraLabel: "额外的使用额度",
      extraValue: "已使用 " + extra + "%（剩余 310 亿个词元）", extraUsedPercent: extra,
      extraSubtext: "从不过期",
    };
    if (used === null) {
      account.quotaDetail.planValue = "无限额度";
      account.quotaPercent = null;
      account.quotaText = "无限额度";
      account.quotaDetail.extraValue = null;
      account.quotaDetail.extraUsedPercent = null;
      account.quotaDetail.extraLabel = null;
    }
    if (used === "fallback") {
      account.quotaDetail = null;
      account.quotaPercent = 76;
      account.quotaText = "剩余 76%";
    }
    state.stateVersion = version;
    window.listeners["manager-state-changed"]({payload: state});
  }, {used, extra, version: ++version});
  await change(24);
  await drawer.getByText(/24%/).first().waitFor();
  for (const value of ["已用 24%", "剩余 76%", "额外额度", "已用 0%", "剩余 310 亿个词元", "12月31日重置"]) {
    assert.equal(await drawer.getByText(value, {exact: true}).count(), 1, value);
  }
  assert.equal((await drawer.innerText()).match(/12月31日/g).length,1);
  assert.equal(await drawer.locator("[data-desktop-pin-id],[data-reload-uuid],[data-toggle-lightweight-uuid]").count(),0);
  for(const target of [".wx-stage-header [data-reload-uuid]", ".wx-stage-header [data-toggle-lightweight-uuid]", ".mb-session.active [data-desktop-pin-id]"]) {
    assert.equal(await page.locator(target).count(),1,target);
  }
  const fits = () => drawer.locator(".mb-plan, .mb-plan *").evaluateAll(nodes => nodes.every(n=>n.scrollWidth <= n.clientWidth + 1));
  assert.ok(await fits());
  await drawer.screenshot({path: shots + "/quota.png"});
  assert.equal(await ratio(drawer),24);
  const badge = page.locator(".mb-session.active .mb-usage");
  assert.equal(await badge.innerText(),"已用 24%");
  await badge.hover();
  await page.waitForTimeout(2250);
  assert.equal(await preview.isVisible(), false);
  await checkSelected(ceo, 'CEO007', 24);
  await page.mouse.move(620,300);
  await page.setViewportSize({width:1024,height:680});
  await page.locator('[data-appearance-theme="dark"]').first().click();
  await drawer.waitFor();
  await drawer.screenshot({path: shots + "/quota-dark.png"});
  assert.ok(await fits());
  for (const used of [0,1,4,24,85,99,100]) {
    await change(used, used === 100 ? 35 : 0);
    await drawer.locator('.quota-bar-track[aria-valuenow="' + used + '"]').waitFor();
    assert.equal(await ratio(drawer),used);
    assert.equal(await drawer.locator('.quota-val').innerText(), '已用 ' + used + '%');
    if (used === 100) assert.match(await drawer.locator('.mb-plan-extra').innerText(),/已用 35%/);
    assert.ok(await fits());
  }
  await change(null);
  await drawer.getByText('无限额度').waitFor();
  assert.equal(await drawer.locator('.quota-bar-track,.mb-plan-extra').count(),0);
  await change('fallback');
  await drawer.getByText('套餐额度').waitFor();
  assert.equal(await ratio(drawer),24);
  await page.setViewportSize({width:1360,height:860});
  await page.locator('[data-desktop-tab="contacts"]').click();
  const contact = page.locator('.wx-contact-row[data-switch-uuid="row-1"]');
  await contact.hover();
  await page.waitForTimeout(2250);
  assert.equal(await preview.isVisible(), false);
  await page.screenshot({path: shots + '/quota-contacts.png'});
  const contactText = contact.locator('.wx-quota-text:visible');
  assert.match(await contactText.innerText(), /18%/);
  assert.ok(await contactText.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Visible percentage on hover');
  for (const [id, used] of [[1, 18], [2, 0], [3, 42]]) {
    const meter = page.locator('.wx-contact-row[data-switch-uuid="row-' + id + '"] .wx-quota-bar');
    const percent = await meter.evaluate(bar =>
      Math.round(100 * bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width));
    assert.equal(percent, used, 'Contact meter for row-' + id);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS quota percentages, extra, unlimited, fallback, labels, hover, switching, header tools, contact and account meters');
} finally {
  await browser.close();
}
