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
page.setDefaultTimeout(5000);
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
  const classic = !!process.env.LAKE_BASELINE;
  const nav = name => page.locator('.lake-shell > nav').getByRole('button',{ name,exact:true }).click();
  const top = title => page.locator('.lake-top').getByTitle(title,{exact:true}).click();
  const snap = async name => { await page.waitForTimeout(250); await page.screenshot({path:shots+'/'+name+'.png'}); };
  for (const [lang,theme] of [['zh-CN','light'], ['en','dark']]) {
    await page.addInitScript(({lang,theme,classic})=>{
      localStorage.setItem('maam_language',lang);
      localStorage.setItem('maam_theme_mode',theme);
      localStorage.setItem('muse.board.layout',classic?'classic':'lake');
    },{lang,theme,classic});
    await page.goto('http://mock.local/');
    await page.waitForSelector('.mb-row');
    await snap((classic?'original':'lake')+'-'+lang);
    if (!classic && lang === 'zh-CN') {
      await page.getByRole('button',{name:'任务视图'}).click();
      await page.locator('.lake-task').first().click();
      await page.locator('.mb-composer textarea').fill('湖面草稿');
      await nav('会话中心'); await nav('任务工作台');
      assert.equal(await page.locator('.mb-composer textarea').inputValue(),'湖面草稿');
      await snap('lake-tasks');
      await page.locator('.mb-heading').getByRole('button',{name:'任务记录'}).click();
      await page.locator('.tc-center .mb-heading').getByRole('button',{name:'任务工作台'}).click();
      await top('任务队列');
      await page.locator('.lake-pop select').selectOption({label:'4'});
      await page.keyboard.press('Escape');
      await page.keyboard.press('Control+k');
      await page.locator('.lake-pop input').fill('账号管理');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.lake-pop',{state:'hidden'});
      await page.locator('.mb-row').first().click();
      await page.getByRole('button',{name:'打开 Muse 网页'}).click();
      await page.waitForSelector('.wx-stage-webview');
      const bounds = () => page.waitForFunction(()=>{
        const rect = document.querySelector('.wx-stage-webview')?.getBoundingClientRect();
        const bottom = document.querySelector('.wx-stage-header')?.getBoundingClientRect().bottom;
        return rect && Math.abs(window.bounds.width - rect.left - 1)<1 && Math.abs(window.bounds.topOffset-bottom)<1;
      });
      await bounds(); await snap('lake-web');
      await top('切换侧栏'); await bounds(); await top('切换侧栏'); await bounds();
      await top('后退'); await page.waitForSelector('.mb-panel');
      await top('前进'); await page.waitForSelector('.wx-stage-webview');
      for (let i=0; i<20; i++) {
        await nav('任务工作台'); await page.waitForSelector('.mb-row');
        await nav('会话中心'); await page.waitForSelector('#app:not([inert])');
      }
      await nav('任务工作台');
      await page.locator('.lake-shell nav button[title="CEO007"]').click();
      await page.locator('#cue-direct-input').fill('chat draft');
      await nav('任务工作台'); await nav('会话中心');
      assert.equal(await page.locator('#cue-direct-input').inputValue(),'chat draft');
      await snap('lake-chat');
      await nav('团队中心'); await page.waitForSelector('.mb-team'); await snap('lake-team');
      await nav('应用设置'); await page.waitForSelector('.settings-modal-card'); await snap('lake-settings');
      await page.locator('#settings-close-x-btn').click();
    }
    if (!classic) assert.equal(await page.locator('.lake-shell').count(),1);
  }
  assert.deepEqual(errors, []);
} finally {await browser.close()}
