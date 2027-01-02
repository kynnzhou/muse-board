// Local isolated fixtures. No real accounts or outbound requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
const source = readFileSync('src-tauri/src/session_manager/muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const context = await browser.newContext();
const html = '<!doctype html><meta charset="utf-8"><div id="root"><aside><header>示例 空闲中</header><nav>' +
 '<button aria-label="动态" aria-pressed="true"></button><button aria-label="批准" aria-pressed="false"></button>' +
 '<button aria-label="身份" aria-pressed="false"></button></nav><div id="content"><h3>批准记录</h3></div></aside><main aria-label="聊天消息"></main></div>';
try {
  const p = await context.newPage();
  await p.route('**/*', r => r.fulfill({ contentType:'text/html; charset=utf-8', body:html }));
  await p.addInitScript(() => {
    window.now=1700000000000; Date.now=()=>window.now;
    window.setTimeout=window.setInterval=()=>0;
  });
  await p.goto('https://muse.ai/');
  await p.evaluate(() => {
    window.moves=0;window.wakes=0;window.tabs=[];window.clicks=0;
    document.getElementById('root').addEventListener('pointermove',()=>window.moves++);
    window.addEventListener('focus',()=>window.wakes++);
    for(const b of document.querySelectorAll('nav button')) b.onclick=()=>{
      window.tabs.push(b.getAttribute('aria-label'));
      for(const t of document.querySelectorAll('nav button')) t.setAttribute('aria-pressed',String(t===b));
    };
    document.addEventListener('click', e=>{if(e.target.textContent==='允许一次') window.clicks++;});
  });
  await p.evaluate(s => window.eval('('+s+')({simple:true,demandActive:false},1)'), source);
  const pulse = (ms, active=false, background=true) => p.evaluate(({ms,active,background})=>{
    window.now+=ms;const s=window.__museBoardReview;
    s.pulse(background,false,false,false,'',true,true,active);
    return {status:s.status,display:s.displayStatus,sample:s.sleepSample()};
  },{ms,active,background});
  for(let i=0;i<180;i++) {
    assert.equal((await pulse(4000)).status,'standbyLoaded');
    assert.equal(await p.evaluate(()=>window.__museBoardReview.recover(1,Date.now()+2000)),false);
  }
  assert.deepEqual(await p.evaluate(()=>[window.moves,window.wakes,window.tabs,window.clicks]),[0,0,[],0]);
  assert.equal((await pulse(0)).sample.safe,true);
  assert.ok((await pulse(0)).sample.quietMs>=180000);
  assert.equal((await pulse(0,false,false)).display,'foregroundIdle');
  console.log('PASS 12 simulated idle minutes cause no wake, reload, tab switching or approval, including foreground idle');
  await p.locator('#content').evaluate(el=>el.innerHTML='<h3>需要审核</h3><section data-request-id="task">允许助手访问网页来完成这项任务？<button>允许一次</button><button>拒绝</button></section><h3>批准记录</h3>');
  assert.equal((await pulse(4000)).sample.safe,false);
  assert.equal((await pulse(0)).sample.pending,true);
  assert.equal(await p.evaluate(()=>window.clicks),0);
  await pulse(4000,true); await pulse(4000,true);
  assert.deepEqual(await p.evaluate(()=>window.tabs),['批准']);
  assert.equal(await p.evaluate(()=>window.clicks),1);
  await pulse(4000,false); await pulse(4000,false);
  assert.equal(await p.evaluate(()=>window.clicks),1);
  console.log('PASS dormant approval is observed without execution, activation opens Approval and uses existing approval policy once');
  await p.locator('#content').evaluate(el=>el.innerHTML='<h3>批准记录</h3>');
  assert.equal((await pulse(0)).sample.pending,false);
  await pulse(180000);
  for(const content of ['<textarea>保留草稿</textarea>','<input type="file">','<div data-uploading="true"></div>','<button>停止生成</button>','<dialog open>确认</dialog>','<div data-request-id="new" data-status="pending"></div>']) {
    await p.locator('main').evaluate((el,v)=>el.innerHTML=v,content);
    const result=await pulse(4000);
    if(content.includes('type="file"')) continue; // empty file picker has no selected attachment
    assert.equal(result.sample.safe,false,content);
  }
  await p.locator('main').evaluate(el=>el.innerHTML='新回复');
  assert.ok((await pulse(0)).sample.quietMs<180000);
  await p.locator('header').evaluate(el=>el.textContent='示例 未知状态');
  assert.equal((await pulse(180000)).sample.safe,false);
  console.log('PASS drafts, uploads, running work, dialogs, pending cards, fresh chat updates and unknown avatar states prevent resource release');
  await context.setOffline(true);
  assert.equal((await pulse(4000)).status,'paused');
  assert.equal((await pulse(0)).sample.safe,false);
  console.log('PASS offline dormant pages remain paused and cannot be released on an unknown observation');
  await context.close();
} finally { await browser.close(); }
