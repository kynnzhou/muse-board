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
  for (const [lang,theme] of [['zh-CN','light'], ['en','dark']]) {
    await page.addInitScript(({lang,theme,classic})=>{
      localStorage.setItem('maam_language',lang);
      localStorage.setItem('maam_theme_mode',theme);
      localStorage.setItem('muse.board.layout',classic?'classic':'lake');
    },{lang,theme,classic});
    await page.goto('http://mock.local/');
    await page.waitForSelector('.mb-row');
    await page.screenshot({path: shots+'/'+(classic?'original':'lake')+'-'+lang+'.png'});
    if (!classic) assert.equal(await page.locator('.lake-shell').count(),1);
  }
  assert.deepEqual(errors, []);
} finally {await browser.close()}
