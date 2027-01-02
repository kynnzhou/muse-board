// Local fixtures only. No Muse accounts, network requests or real approvals.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
const source = readFileSync(process.env.MUSE_APPROVAL_SCRIPT || 'src-tauri/src/session_manager/muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const context = await browser.newContext();
const html = '<!doctype html><meta charset="utf-8"><div id="root"><aside><header>示例 空闲中</header>' +
  '<nav><button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button>' +
  '<button aria-label="身份" aria-pressed="false"></button></nav><div id="content"><h3>批准记录</h3><p>已允许 · 刚刚</p></div></aside><main></main></div>';
const card = id => '<h3>需要审核</h3><section data-request-id="' + id + '">允许助手访问网页来完成这项任务？' +
  '<button>允许一次</button><button>拒绝</button></section><h3>批准记录</h3>';
async function start() {
  const p = await context.newPage();
  await p.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await p.addInitScript(() => {
    window.time = 1700000000000; Date.now = () => window.time;
    // The native host must recover pages even with all page timers throttled.
    window.setTimeout = window.setInterval = () => 0;
    window.moves = 0; window.tabs = []; window.consent = [];
  });
  await p.goto('https://muse.ai/');
  await p.evaluate(() => {
    for (const b of document.querySelectorAll('nav button')) b.onclick = () => {
      window.tabs.push(b.getAttribute('aria-label'));
      for (const t of document.querySelectorAll('nav button')) t.setAttribute('aria-pressed', String(t === b));
    };
    document.addEventListener('click', e => { if (e.target.textContent === '允许一次') window.consent.push(e.target.closest('section').dataset.requestId); });
    document.getElementById('root').addEventListener('pointermove', () => window.moves++);
  });
  await p.evaluate(s => window.eval('(' + s + ')({simple:true},1)'), source);
  return p;
}
const pulse = (p, ms = 0, background = true, allow = true, cooling = false) => p.evaluate(args => {
  window.time += args.ms;
  const s = window.__museBoardReview;
  s.pulse(args.background, false, false, args.cooling, '', args.allow);
  return [s.status, s.displayStatus];
}, { ms, background, allow, cooling });
const recover = p => p.evaluate(() => window.__museBoardReview.recover(1, Date.now() + 2000));
try {
  const main = await start();
  await main.locator('main').evaluate(el => el.innerHTML = '<textarea>主力号草稿</textarea>');
  await main.locator('textarea').focus();
  const workers = await Promise.all(Array.from({ length: 4 }, start));
  for (const [i, p] of workers.entries()) {
    assert.equal((await pulse(p))[0], 'waiting');
    await pulse(p, 8000);
    // Old approval receipts can look fresh while the connection is asleep.
    await p.locator('p').evaluate(el => el.textContent = '已允许 · 1分钟前');
    assert.equal((await pulse(p, 52000))[0], 'idleCheck', 'mounted approval history must not bypass idle recovery');
    await pulse(p, 4000); await pulse(p, 4000);
    assert.deepEqual(await p.evaluate(() => window.tabs), ['动态', '批准']);
    assert.equal((await pulse(p, 32000))[0], 'idleStalled');
    const loaded = p.waitForEvent('load');
    await recover(p); await loaded;
    // A reconnect returns to Activity. Restore Approval and handle a queued task.
    await p.evaluate(() => {
      for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed', String(b.getAttribute('aria-label') === '动态'));
      document.querySelector('header').textContent = '示例 已连接';
      document.querySelector('nav button[aria-label="批准"]').onclick = () => {
        for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed', String(b.getAttribute('aria-label') === '批准'));
        document.getElementById('content').innerHTML = window.queuedCard;
      };
    });
    await p.evaluate(c => window.queuedCard = c, card('queued-' + i));
    await p.evaluate(s => window.eval('(' + s + ')({simple:true},2)'), source);
    await pulse(p, 4000); await pulse(p, 4000);
    assert.equal(await p.evaluate(() => window.__museBoardReview.clicks), 1);
    assert.equal(await p.locator('button[aria-label="批准"]').getAttribute('aria-pressed'), 'true');
    await p.close();
  }
  assert.equal(await main.locator('textarea').inputValue(), '主力号草稿');
  assert.equal(await main.evaluate(() => document.activeElement.tagName), 'TEXTAREA');
  console.log('PASS four parked accounts recover mounted idle, restore Approval and approve queued requests without switching the master');
  const moved = await start();
  await moved.evaluate(c => {
    document.getElementById('root').addEventListener('pointermove', () => {
      document.querySelector('header').textContent = '示例 已连接';
      document.getElementById('content').innerHTML = c;
    }, { once: true });
  }, card('root-wake'));
  await pulse(moved); await pulse(moved, 8000); await pulse(moved, 4000);
  assert.equal(await moved.evaluate(() => window.moves), 1, 'wake movement must pass through the application root');
  assert.equal(await moved.evaluate(() => window.__museBoardReview.clicks), 1);
  assert.equal((await pulse(moved, 600000))[0], 'submitted');
  assert.equal(await recover(moved), false);
  await moved.close();
  console.log('PASS root-level wake listeners can reconnect and deliver approvals without reloading');
  const guarded = await start();
  await pulse(guarded); await pulse(guarded, 60000); await pulse(guarded, 4000); await pulse(guarded, 4000);
  assert.equal((await pulse(guarded, 32000))[0], 'idleStalled');
  for (const [content, reason] of [
    ['<textarea>保留草稿</textarea>', 'holdDraft'],
    ['<button>停止生成</button>', 'holdTask'],
    ['<div data-uploading="true"></div>', 'holdUpload'],
    ['<dialog open>确认</dialog>', 'holdDialog'],
    ['<div data-request-id="new" data-status="pending">待处理</div>', 'holdRequest'],
  ]) {
    await guarded.locator('main').evaluate((el, value) => el.innerHTML = value, content);
    assert.equal((await pulse(guarded, 4000))[0], reason);
    assert.equal(await recover(guarded), false);
  }
  await guarded.locator('main').evaluate(el => el.replaceChildren());
  assert.equal((await pulse(guarded, 4000, true, true, true))[0], 'cooldown');
  assert.equal(await recover(guarded), false);
  await pulse(guarded, 4000, false);
  assert.equal(await recover(guarded), false);
  assert.deepEqual(await guarded.evaluate(() => window.consent), []);
  await guarded.close();
  const connected = await start();
  await connected.locator('header').evaluate(el => el.textContent = '示例 已连接');
  for (const ms of [0, 60000, 32000, 600000]) {
    assert.equal((await pulse(connected, ms))[0], 'waiting');
    assert.equal(await recover(connected), false);
  }
  assert.deepEqual(await connected.evaluate(() => window.tabs), []);
  await connected.close(); await main.close();
  console.log('PASS connected pages, foreground, drafts, uploads, running tasks, dialogs, pending requests and cooldown remain protected');
} finally { await context.close(); await browser.close(); }
