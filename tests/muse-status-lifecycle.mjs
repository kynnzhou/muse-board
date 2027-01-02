// Isolated markup only. All navigation is fulfilled locally.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
const script = readFileSync('src-tauri/src/session_manager/muse_web_approval.js','utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
const tabs = '<nav><button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button><button aria-label="身份" aria-pressed="false"></button></nav>';
const receipt = '<h3>批准记录</h3>';
const panel = '<aside><header>示例 空闲中</header>'+tabs+'<div>'+receipt+'</div></aside>';
const card = '<h3>需要审核</h3><section data-request-id="pending">为示例使用你已登录的浏览器？<button>使用浏览器</button><button>不使用</button></section>';
async function page(html, policy = {}) {
 const p = await browser.newPage();
 await p.route('**/*', r=>r.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><div id="root">'+html+'</div>'}));
 await p.addInitScript(()=>{
  window.time=1700000000000;Date.now=()=>window.time;
  window.setTimeout=window.setInterval=()=>0;
  window.wakes=0;window.moves=0;window.clicked=[];
  window.addEventListener('focus',()=>window.wakes++);
  document.addEventListener('pointermove',()=>window.moves++);
  document.addEventListener('click',e=>window.clicked.push(e.target.textContent || e.target.getAttribute('aria-label')));
 });
 await p.goto('https://muse.ai/');
 await p.evaluate(({script,policy})=>window.eval('('+script+')('+JSON.stringify({simple:true,accountName:'示例',...policy})+',1)'),{script,policy});
 return p;
}
async function pulse(p, {recovery=true,pending=false,active=true,background=true,epoch=1,phase=''}={}) {
 return p.evaluate(({recovery,pending,active,background,epoch,phase})=>{
  window.time+=4000;
  const s=window.__museBoardReview;
  s.pulse(background,false,false,false,phase,true,true,active,recovery,epoch,pending);
  return {status:s.status,display:s.displayStatus};
 },{recovery,pending,active,background,epoch,phase});
}
try {
 const p = await page(panel);
 for(let i=0;i<32;i++) await pulse(p);
 assert.equal((await pulse(p)).status,'idleStalled');
 const before = await p.evaluate(()=>[wakes,moves,clicked]);
 for(let i=0;i<180;i++) {
  assert.deepEqual(await pulse(p,{recovery:false}),{status:'retained',display:'retained'});
  assert.equal(await p.evaluate(()=>window.__museBoardReview.recover(1,Date.now()+2000)),false);
 }
 assert.deepEqual(await p.evaluate(()=>[wakes,moves,clicked]),before);
 assert.deepEqual(await pulse(p,{recovery:false,phase:'recoveryExhausted'}),{status:'recoveryExhausted',display:'recoveryExhausted'});
 assert.equal((await pulse(p,{epoch:2})).status,'waiting');
 await p.close();
 console.log('PASS recovery stops immediately, stale idle states clear, retention is passive, genuine exhaustion remains visible, new work rearms');
 const closed = '<button id="opener" aria-controls="status-panel">状态</button><div id="status-panel" hidden>'+panel+'</div>';
 for(const avatar of [false,true]) {
  const markup = avatar ? closed.replace('aria-controls="status-panel"','').replace('>状态</button>','><span data-hatch-avatar-host>示例</span></button>') : closed;
  const p = await page(markup);
  await p.locator('#opener').evaluate((b,card)=>b.onclick=()=>{
   const el=document.querySelector('#status-panel');el.hidden=false;
   el.querySelector('aside > div').insertAdjacentHTML('afterbegin',card);
  },card);
  for(let i=0;i<30;i++) await pulse(p,{active:false});
  assert.equal(await p.evaluate(()=>clicked.length),0);
  assert.equal((await pulse(p,{background:false,pending:true})).status,'holdForeground');
  assert.equal(await p.evaluate(()=>clicked.length),0);
  await pulse(p,{pending:true});await pulse(p,{pending:true});
  assert.deepEqual(await p.evaluate(()=>clicked),[avatar?'示例':'状态','使用浏览器']);
  await pulse(p,{pending:true});
  assert.equal(await p.evaluate(()=>window.__museBoardReview.clicks),1);
  await p.close();
 }
 console.log('PASS pending work opens recognized hidden panel in background and approves once, dormant and foreground pages stay untouched');
 for(const extra of ['<textarea>保留草稿</textarea>','<input type="text" value="未提交内容">','<dialog open>确认</dialog>','<div data-uploading="true"></div>']) {
  const p=await page(closed+extra);
  await pulse(p,{pending:true});
  assert.equal(await p.evaluate(()=>clicked.length),0,extra);
  await p.close();
 }
 for(const markup of [closed.replace('</button>','</button><button aria-controls="status-panel">另一入口</button>'),'<main aria-label="聊天消息">'+closed+'</main>',closed.replace('aria-controls="status-panel"','')]) {
  const p=await page(markup);
  assert.equal((await pulse(p,{pending:true})).status,'panelUnavailable');
  assert.equal(await p.evaluate(()=>clicked.length),0);
  await p.close();
 }
 const p2=await page(closed);
 for(let i=0;i<30;i++) await pulse(p2,{pending:true});
 assert.equal((await pulse(p2,{pending:true})).status,'panelUnavailable');
 assert.equal(await p2.evaluate(()=>clicked.length),3);
 await pulse(p2,{pending:true,epoch:2});
 assert.equal(await p2.evaluate(()=>clicked.length),4);
 await p2.close();
 console.log('PASS draft, dialog, upload, ambiguous, unrecognized and chat controls stay protected, retries stop at three and reset only for new work');
} finally {await browser.close();}
