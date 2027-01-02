// Isolated local markup. No Muse account, network request or real approval.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
const source = readFileSync('src-tauri/src/session_manager/muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const html = '<!doctype html><div id="root"><aside><header>文章002 空闲中</header><nav>' +
  '<button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button>' +
  '<button aria-label="身份" aria-pressed="false"></button></nav><div aria-label="需要审核"><h3>需要审核</h3>' +
  '<section><div>为⁨kynnzhou⁩使用你已登录的浏览器？</div><div>文章002 wants to open your signed-in browser to continue the requested browsing task. 此任务来自 Muse 后台工作。</div>' +
  '<button>使用浏览器</button><button>不使用</button></section><h3>批准记录</h3></div></aside></div>';
const page = await browser.newPage();
await page.route('**/*', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
await page.addInitScript(() => {
  window.now = 1700000000000; Date.now = () => window.now;
  window.setTimeout = window.setInterval = () => 0;
  window.domClicks = [];
  document.addEventListener('click', e => window.domClicks.push(e.target.textContent));
});
await page.goto('https://muse.ai/');
await page.evaluate(s => window.eval('(' + s + ')({simple:true,browser:true,web:true,receive:true},1)'), source);
await page.evaluate(() => window.__museBoardReview.pulse(false, false, true, false, '', true, true, true, true, 1, true));
assert.deepEqual(await page.evaluate(() => [window.__museBoardReview.clicks, window.domClicks]), [1, ['使用浏览器']]);
console.log('PASS specific browser approval wins when simple, browser, web and receive are all enabled');

// Muse's selected-avatar panel can render several collapsed request summaries
// beside a separate expanded detail card. The active card keeps the native
// review-section label and exact action pair, while receipt history follows.
const fallbackPage = await browser.newPage();
await fallbackPage.route('**/*', r => r.fulfill({
  contentType: 'text/html; charset=utf-8',
  body: '<!doctype html><aside><nav>' +
    '<button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button>' +
    '<button aria-label="身份" aria-pressed="false"></button></nav><div aria-label="需要审核">' +
    '<button aria-expanded="false">为⁨kynnzhou⁩使用你已登录的浏览器？ 文章002 wants to start a signed-in browser task in your logged-in browser.</button>' +
    '<button aria-expanded="false">为⁨kynnzhou⁩使用你已登录的浏览器？ 文章002 wants to start a signed-in browser task to complete the requested browsing action.</button>' +
    '<button aria-expanded="false">为⁨kynnzhou⁩使用你已登录的浏览器？ 文章002 wants to start a task in your signed-in browser.</button>' +
    '<section aria-label="你已登录的浏览器的批准请求">' +
    '<button aria-expanded="true">为⁨kynnzhou⁩使用你已登录的浏览器？ 文章002 wants to open your signed-in browser to continue the requested browsing task. 隐藏详情</button>' +
    '<div>任务：只读核查作品状态，不执行写操作。</div>' +
    '<div>文章002 wants to open your signed-in browser to continue the requested browsing task.</div>' +
    '<button>使用浏览器</button><button>不使用</button></section></div>' +
    '<div aria-label="批准记录"><h3>批准记录</h3><button>已允许</button></div></aside>'
}));
await fallbackPage.addInitScript(() => {
  window.domClicks = [];
  document.addEventListener('click', e => window.domClicks.push(e.target.textContent));
});
await fallbackPage.goto('https://muse.ai/');
await fallbackPage.evaluate(s => window.eval('(' + s + ')({simple:true,browser:true,web:true,receive:true},1)'), source);
await fallbackPage.evaluate(() => window.__museBoardReview.pulse(false, false, true, false, '', true, true, true, true, 1, true));
assert.deepEqual(await fallbackPage.evaluate(() => [window.__museBoardReview.clicks, window.domClicks]), [1, ['使用浏览器']]);
console.log('PASS browser approval is recognized in a headingless selected-avatar review section');
await fallbackPage.close();
await page.close();
await browser.close();
