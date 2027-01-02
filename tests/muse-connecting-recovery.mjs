// Isolated local markup. No account access, real tasks or outbound requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
const source = readFileSync(process.env.MUSE_APPROVAL_SCRIPT || 'src-tauri/src/session_manager/muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const skeleton = '<div id="content" aria-label="正在加载状态详情"><div aria-busy="true">加载中</div></div>';
async function start(status = '正在连接…', extra = '') {
  const p = await browser.newPage();
  await p.route('**/*', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><div id="root"><aside><header>示例 ' + status + '</header><nav><button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button><button aria-label="身份" aria-pressed="false"></button></nav>' + skeleton + '</aside><main>' + extra + '</main></div>' }));
  await p.addInitScript(() => {
    window.now = 1700000000000; Date.now = () => window.now;
    window.setTimeout = window.setInterval = () => 0;
    window.wakes = 0; window.moves = 0; window.clicks = 0;
    window.addEventListener('focus', () => window.wakes++);
    document.addEventListener('pointermove', () => window.moves++);
    document.addEventListener('click', () => window.clicks++);
  });
  await p.goto('https://muse.ai/');
  await p.evaluate(s => window.eval('(' + s + ')({simple:true,demandActive:false},1)'), source);
  return p;
}
async function pulse(p, ms = 0, { background = false, active = true, startup = true, cooling = false, recovery = true } = {}) {
  return p.evaluate(args => {
    window.now += args.ms;
    const s = window.__museBoardReview;
    s.pulse(args.background, false, args.startup, args.cooling, '', true, true, args.active, args.recovery, 1);
    return { status: s.status, sample: s.sleepSample() };
  }, { ms, background, active, startup, cooling, recovery });
}
const recover = (p, startup = true, foreground = true) => p.evaluate(({startup,foreground}) => window.__museBoardReview.recover(1, Date.now() + 2000, startup, foreground), {startup,foreground});
try {
  for (const avatar of ['正在连接…', '正在连接...', '正在重新连接…', '正在重连', '连接中', '重连中', 'Connecting…', 'Reconnecting...']) {
    const p = await start(avatar);
    const result = await pulse(p);
    assert.equal(result.sample.running, false, avatar + ' must not invent running work');
    assert.equal(result.sample.safe, false, avatar + ' is not confirmed idle');
    await pulse(p, 8000);
    assert.equal((await pulse(p, 24000)).status, 'stalled', avatar + ' must reach guarded recovery');
    assert.equal(await p.evaluate(() => window.clicks), 0);
    const loaded = p.waitForEvent('load');
    assert.equal(await recover(p), true);
    await loaded;
    await p.close();
  }
  console.log('PASS connecting labels never imply running work and stalled foreground pages recover without a chat click');
  for (const background of [false, true]) {
    const p = await start('已连接');
    await p.locator('#content').evaluate(el => { el.removeAttribute('aria-label'); el.innerHTML = '<h3>批准记录</h3>'; });
    assert.equal((await pulse(p, 0, {background,startup:false})).status, 'waiting');
    await p.locator('header').evaluate(el => el.textContent = '示例 正在连接…');
    await p.locator('#content').evaluate(el => { el.setAttribute('aria-label','正在加载状态详情'); el.innerHTML = '<div aria-busy="true">加载中</div>'; });
    await pulse(p, 4000, {background,startup:false});
    assert.equal((await pulse(p, 32000, {background,startup:false})).status, background ? 'panelStalled' : 'viewStalled');
    const loaded = p.waitForEvent('load');
    assert.equal(await recover(p, !background, !background), true);
    await loaded;
    await p.close();
  }
  console.log('PASS previously mounted panels recover in both foreground and background after connection loss');
  for (const [extra, reason] of [
    ['<textarea>保留草稿</textarea>', 'holdDraft'],
    ['<button>停止生成</button>', 'holdTask'],
    ['<div data-uploading="true"></div>', 'holdUpload'],
    ['<dialog open>确认</dialog>', 'holdDialog'],
    ['<div data-request-id="pending" data-status="pending">待审核</div>', 'holdRequest'],
  ]) {
    const p = await start('正在连接…', extra);
    await pulse(p);
    assert.equal((await pulse(p,32000)).status, reason);
    assert.equal(await recover(p), false);
    assert.equal(await p.evaluate(() => window.clicks), 0);
    await p.close();
  }
  for (const avatar of ['正在生成', '正在执行任务', '工作中', 'Thinking']) {
    const p = await start(avatar);
    assert.equal((await pulse(p)).sample.running, true);
    assert.equal((await pulse(p,32000)).status, 'holdTask');
    assert.equal(await recover(p), false);
    await p.close();
  }
  console.log('PASS drafts, active generation, uploads, dialogs and pending requests still block reload');
  const dormant = await start();
  for (let i=0; i<180; i++) {
    const result = await pulse(dormant,4000,{background:true,active:false,recovery:false});
    assert.equal(result.status,'standbyLoaded');
    assert.equal(result.sample.running,false);
    assert.equal(result.sample.safe,false);
    assert.equal(await recover(dormant,false,false),false);
  }
  assert.deepEqual(await dormant.evaluate(() => [wakes,moves,clicks]),[0,0,0]);
  await dormant.close();
  console.log('PASS twelve dormant minutes produce no synthetic wake, navigation, approval or false task demand');
} finally { await browser.close(); }
