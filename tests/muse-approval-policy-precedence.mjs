// Isolated local markup. No Muse account, network request or real approval.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
const source = readFileSync('src-tauri/src/session_manager/muse_web_approval.js', 'utf8');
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
await page.close();
await browser.close();
