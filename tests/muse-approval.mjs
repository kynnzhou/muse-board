import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const dir = 'src-tauri/src/session_manager/';
const watcher = readFileSync(dir + 'muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const generic = readFileSync(dir + 'webview_scripts.rs', 'utf8').split('const WEBVIEW_AUTO_APPROVE_WATCHER_JS: &str = r#"')[1].split('"#;')[0];
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
const use = '为周可使用你已登录的浏览器？';
const web = '允许文章002访问网页来完成这项任务？';
const receive = '接受来自周可的 1 个文件？';
const make = (id, title=use, yes='使用浏览器', no='不使用', info='', attr='') =>
  '<section data-request-id="'+id+'"><div>'+title+'</div><div>'+info+'</div><div><button '+attr+'>'+yes+'</button><button>'+no+'</button></div></section>';
const all = {browser:true,web:true,receive:true};
async function start(html, url='https://muse.ai/') {
  const page = await browser.newPage();
  page.on("pageerror", e => { throw e; });
  page.setDefaultTimeout(4000);
  // Fulfil locally before navigation. No real account, storage or network.
  await page.route('**/*', route => route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><body>'+html+'</body>'}));
  await page.addInitScript(() => {
    window.clicks = [];
    document.addEventListener('click',e => window.clicks.push([e.target.closest('section')?.dataset.requestId, e.target.textContent]),true);
    window.__maamAutoApprove = location.origin === 'https://muse.ai';
  });
  await page.goto(url);
  await page.addScriptTag({content:generic});
  return page;
}
const apply = (page,config,n) => page.evaluate('('+watcher+')('+JSON.stringify(config)+','+n+')');
const check = async (page,want) => assert.deepEqual(await page.evaluate(()=>window.clicks),want);
try {
  // The generic watcher has always been disabled for consent on Muse. It
  // must also stay free of observers and timers when the global flag is on.
  for (const [url, expected] of [['https://muse.ai/',0],['https://www.museai.com/',0],['https://other.invalid/',1]]) {
    const scheduler = await start('',url);
    const result = await scheduler.evaluate(script=>{
      window.__maamAutoApprove = false;
      window.__maamSyncAutoApproveWatcher();
      window.__maamAutoApproveWatcher = false;
      window.__maamAutoApprove = true;
      let observers=0, intervals=0;
      const Observer = window.MutationObserver, interval = window.setInterval;
      window.MutationObserver = class extends Observer { constructor(fn) { super(fn); observers++; } };
      window.setInterval = (...args) => { intervals++; return interval(...args); };
      try {
        window.eval(script);
        window.__maamSyncAutoApproveWatcher();
        return [observers, intervals, window.__maamIsDangerText('确认支付')];
      } finally {
        window.__maamAutoApprove = false;
        window.__maamSyncAutoApproveWatcher();
        window.MutationObserver = Observer;
        window.setInterval = interval;
      }
    },generic);
    assert.deepEqual(result,[expected,expected,true],url);
    await scheduler.close();
  }
  console.log('PASS no generic approval observer or timer on Muse; generic path and danger helper retained');
  // Model the disclosure controls in Muse's pending sidebar, including bidi-isolated names.
  const heading = '为\u2068示例\u2069使用你已登录的浏览器？';
  const summary = 'Demo wants to start a signed-in browser task. 此任务来自 Muse 后台工作。';
  const details = '<button aria-expanded="true">'+summary+'<span>隐藏详情</span></button>' +
    '<dl><dt>联系信息</dt><dd>示例</dd></dl><div>任务</div><div>核对页面标题</div>';
  const closed = '<button aria-expanded="false">'+heading+' Demo wants to open a signed-in browser task in your logged-in browser. 显示批准详情</button>';
  // Regression from the article worker's WeChat read-only browser request.
  // Full mode permits literal keyword mentions. Precise mode uses its list.
  const permalinkTask = '只读核公众号嗳哩吥哩跨年「辞暮尔尔烟火年年，2027岁岁安澜」发表记录：是否已发表/审核中，永久链接，首评，阅读/分享/在看，警告原文，防重复不重发。若需扫码登录停手报页面原文。Starting URL: https://mp.weixin.qq.com';
  for (const config of [{browser:true}, {simple:true}]) {
    const content = details + '<div>'+permalinkTask+'</div>';
    const expanded = make('permalink-open',use,'使用浏览器','不使用',content);
    const collapsed = '<section data-request-id="permalink-closed"><button aria-expanded="false">'+use+' '+summary+' '+permalinkTask+'</button></section>';
    const page = await start('<aside><h3>需要审核</h3>'+expanded+collapsed+'<h3>批准记录</h3>'+make('permalink-history',use,'使用浏览器','不使用',content)+'</aside>');
    await page.locator('[data-request-id="permalink-closed"] button').evaluate((el, html) => {
      el.onclick = () => el.closest('section').outerHTML = html;
    }, make('permalink-closed',use,'使用浏览器','不使用',content));
    await apply(page,{...config,mode:"full"},1);
    await page.waitForFunction(()=>window.__museBoardReview.clicks === 2);
    assert.deepEqual(await page.evaluate(()=>clicks.map(([id,text])=>[id,text==='使用浏览器' ? text : '展开'])),
      [['permalink-open','使用浏览器'],['permalink-closed','展开'],['permalink-closed','使用浏览器']]);
    await page.waitForTimeout(450);
    assert.equal(await page.evaluate(()=>window.__museBoardReview.clicks),2);
    await page.close();
    for (const extra of ['永久允许','永久授权','<button title="永久允许">详情</button>','确认支付','确认付款','转账','删除账号']) {
      const blocked = await start('<aside><h3>需要审核</h3>'+make('permalink-blocked',use,'使用浏览器','不使用',details+extra)+'</aside>');
      await apply(blocked,config,1);
      await blocked.waitForFunction(()=>['manual','choices'].includes(window.__museBoardReview.status));
      await check(blocked,[]);
      await blocked.close();
    }
  }
  console.log('PASS WeChat permalink browser requests, collapsed and expanded, deduplication, history and dangerous consent guards');
  // The command page stays untouched. Each worker receives its own alert
  // after setup, with the approval sidebar initially unmounted.
  const banner = '<div>2 项任务需要你的批准 2 项任务需要审核<button>审核</button></div>';
  const master = await start('<main><textarea>主力号草稿</textarea></main>'+banner);
  const workers = await Promise.all(Array.from({length:4}, () => start('<main>副账号</main>')));
  await apply(master,{},1);
  await Promise.all(workers.map(p=>apply(p,{simple:true},1)));
  await master.bringToFront();
  await master.locator('textarea').focus();
  const upload = '允许文章002使用 Browser 上传这个文件？';
  const requests = [make('browser',heading,'使用浏览器','不使用',details + '准备一篇文章并上传图片'),
    make('upload',upload,'允许','拒绝','文章002想将海报.png上传到网页'),
    make('once','新权限申请','允许','拒绝').replace('</button><button>拒绝','</button><button>允许一次</button><button>拒绝'),
    make('files','接受来自周可的 2 个文件？','接受','拒绝','a.txt · 20 KB b.pdf · 2 MB')];
  const labels = ['使用浏览器','允许','允许一次','接受'];
  await Promise.all(workers.map(async (p,i)=>{
    await p.evaluate(({banner,card})=>{
      document.body.insertAdjacentHTML('beforeend',banner);
      document.querySelector('button').onclick=()=>{
        document.body.insertAdjacentHTML('beforeend','<aside><h3>需要审核</h3><button aria-expanded="false">展开批准详情</button><h3>批准记录</h3><button>允许</button></aside>');
        const disclosure = document.querySelector('aside button');
        disclosure.onclick=()=>{disclosure.outerHTML=card;};
      };
    },{banner,card:requests[i]});
    await p.waitForFunction(()=>window.__museBoardReview.clicks===1);
    await p.waitForTimeout(450);
    assert.deepEqual(await p.evaluate(()=>clicks.map(c=>c[1])), ['审核','展开批准详情',labels[i]]);
    await p.locator('aside h3').first().evaluate((el,html)=>el.insertAdjacentHTML('afterend',html),requests[i]);
    await p.waitForTimeout(450);
    assert.equal(await p.evaluate(()=>window.__museBoardReview.clicks),1);
    await apply(p,{},2);
    await p.locator('aside h3').first().evaluate((el,html)=>el.insertAdjacentHTML('afterend',html),make('off'));
    await p.waitForTimeout(450);
    assert.equal(await p.evaluate(()=>clicks.length),3);
  }));
  await check(master,[]);
  assert.equal(await master.locator('textarea').inputValue(),'主力号草稿');
  assert.equal(await master.evaluate(()=>document.activeElement.tagName),'TEXTAREA');
  const denied = await start('<div role="log">'+banner+'</div><button>批准</button><button>审核</button>' +
    '<div>0 项任务需要审核<button>审核</button></div><aside><h3>需要审核</h3>' +
    make('mixed','是否允许？','允许','拒绝','<button>永久允许</button>') +
    make('busy',web,'允许','拒绝','','aria-busy="true"') +
    make('unsafe',web,'允许','拒绝','确认付款') + make('off',web,'允许','拒绝','<input type=checkbox checked>') +
    make('dead',web,'允许','拒绝','已过期') + make('false',web,'允许','拒绝','','aria-label="始终允许"') +
    make('badpair',web,'允许','拒绝','<button disabled>允许一次</button>') +
    '<form>'+make('form')+'</form><div data-testid="message">'+make('message')+'</div>' +
    '<h3>批准记录</h3>'+make('old')+'</aside><main><h3>需要审核</h3>'+make('fake')+'</main>');
  await apply(denied,{simple:true},1);
  await denied.waitForTimeout(750);
  await check(denied,[]);
  const paused = await start('<aside><h3>需要审核</h3>'+make('pulse')+'</aside>');
  await paused.evaluate(()=>{ window.setInterval=window.setTimeout=()=>0; });
  await apply(paused,{simple:true},1);
  await paused.evaluate(()=>window.__museBoardReview.pulse());
  await check(paused,[['pulse','使用浏览器']]);
  console.log('PASS master draft retained, four workers, panel opening, disclosure, all four buttons, deduplication, host pulse, guards and stop');
  // The native controls have icon labels but no pending banner. The panel
  // mounts asynchronously and may return to Activity after a reconnect.
  const tabs = '<nav><button aria-pressed="true" aria-label="动态"></button>' +
    '<button aria-pressed="false" aria-label="批准"></button><button aria-pressed="false" aria-label="身份"></button></nav>';
  const tabPage = await start('<aside><header>空闲中</header>'+tabs+'<div id="panel"></div></aside>');
  await tabPage.evaluate(card => {
    window.time = Date.now();
    Date.now = () => window.time;
    window.wakes = 0;
    window.addEventListener('focus', e => { if (!e.isTrusted) window.wakes++; });
    for (const btn of document.querySelectorAll('nav button')) btn.onclick = () => {
      document.querySelectorAll('nav button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
      const panel = document.querySelector('#panel');
      panel.innerHTML = '';
      if (btn.getAttribute('aria-label') === '批准') setTimeout(() => {
        panel.innerHTML = '<h3>需要审核</h3>'+card+'<h3>批准记录</h3>';
      }, 100);
    };
  },make('onWake',web,'允许一次','拒绝'));
  await apply(tabPage,{web:true},1);
  await tabPage.waitForFunction(() => window.__museBoardReview.clicks === 1);
  await check(tabPage,[[undefined,''],['onWake','允许一次']]);
  await tabPage.locator('button[aria-label="动态"]').click();
  const tick = (p, ms, background=true) => p.evaluate(({ms,background})=>{
    window.time += ms;
    window.__museBoardReview.pulse(background);
    return window.__museBoardReview.status;
  },{ms,background});
  assert.equal(await tick(tabPage, 20000, false), 'browsing');
  assert.equal(await tick(tabPage, 4000), 'opening');
  await tabPage.waitForFunction(() => document.querySelector('#panel h3'));
  await tick(tabPage, 4000);
  assert.equal(await tabPage.evaluate(()=>window.__museBoardReview.clicks),1);
  await tabPage.evaluate(()=>{window.dispatchEvent(new Event('online'));});
  await tick(tabPage, 12000);
  await tick(tabPage, 4000);
  assert.equal(await tabPage.evaluate(()=>window.wakes), 2);
  await apply(tabPage,{},2);
  await tabPage.evaluate(()=>document.querySelector('nav button').click());
  await tabPage.waitForTimeout(450);
  assert.equal(await tabPage.evaluate(()=>window.__museBoardReview.status),'off');
  assert.equal(await tabPage.evaluate(()=>clicks.length),5);
  const fakeTabs = await start('<div role="log">'+tabs+'</div><form>'+tabs+'</form><article>'+tabs+'</article>'+
    '<div aria-label="批准记录">'+tabs+'</div><dialog open>'+tabs+'</dialog><section data-request-id="bad">'+tabs+'</section>'+
    tabs.replace('aria-label="批准"','aria-label="批准" disabled') + '<button>批准</button>');
  await apply(fakeTabs,all,1);
  await fakeTabs.waitForTimeout(500);
  await fakeTabs.evaluate(()=>document.querySelector('dialog').remove());
  await fakeTabs.waitForFunction(()=>window.__museBoardReview.status === 'notReady');
  await check(fakeTabs,[]);
  const offline = await start('<aside><header>已断开连接</header>'+tabs+'<textarea>保留草稿</textarea></aside>');
  await offline.evaluate(()=>{ window.time = Date.now(); Date.now = () => window.time; });
  await apply(offline,all,1);
  assert.equal(await tick(offline, 0),'waking');
  assert.equal(await tick(offline, 32000),'disconnected');
  const recover = (version=1, delay=2000) => offline.evaluate(({version,delay})=>
    window.__museBoardReview.recover(version, Date.now()+delay),{version,delay});
  assert.equal(await recover(),false);
  await offline.evaluate(()=>{document.querySelector('textarea').value='';window.__maamGroupJobs={job:1};});
  assert.equal(await recover(),false);
  await offline.evaluate(()=>{window.__maamGroupJobs={};document.body.insertAdjacentHTML('beforeend','<progress></progress>');});
  assert.equal(await recover(),false);
  await offline.evaluate(()=>document.querySelector('progress').remove());
  assert.equal(await recover(2),false);
  assert.equal(await recover(1,-1),false);
  await check(offline,[]);
  const reloaded = offline.waitForEvent('load');
  await recover();
  await reloaded;
  assert.equal(await offline.evaluate(()=>typeof window.__museBoardReview),'undefined');
  const network = await start('<aside><header>空闲中</header>'+tabs+'</aside>');
  await network.evaluate(()=>{
    window.time=Date.now(); Date.now=()=>window.time;
    window.wakes=0;
    window.addEventListener('focus',e=>{ if (!e.isTrusted) window.wakes++; });
  });
  await network.context().setOffline(true);
  await apply(network,all,1);
  assert.equal(await tick(network,0),'paused');
  await check(network,[]);
  await network.context().setOffline(false);
  await network.waitForFunction(()=>navigator.onLine);
  assert.equal(await tick(network,4000),'opening');
  await network.evaluate(()=>{
    window.time+=11000;
    window.__museBoardReview.pulse(true,true);
    window.__museBoardReview.pulse(true,true);
  });
  assert.equal(await network.evaluate(()=>window.wakes),2);
  await check(network,[[undefined,'']]);
  await network.close();
  // Reproduce the first start with an idle avatar, selected shield and an
  // indefinitely empty panel. All navigation, including reload, stays local.
  const selectedShield = tabs.replace('true','false').replace('false" aria-label="批准','true" aria-label="批准');
  const emptyPanel = '<aside><header>空闲中</header>'+selectedShield+
    '<div id="content" aria-busy="true"><div role="progressbar"></div></div></aside>';
  const fakeTime = p => p.evaluate(()=>{window.time=Date.now();Date.now=()=>window.time;});
  const requestStartup = (p,front=false) => p.evaluate(front=>
    window.__museBoardReview.recover(1, Date.now()+2000, true, front),front);
  const startupPages = await Promise.all(Array.from({length:4},(_,i)=>start(emptyPanel+
    (i===3?'<textarea>未发送</textarea>':''))));
  await Promise.all(startupPages.map(async (p,i)=>{
    await fakeTime(p);
    await apply(p,all,1);
    assert.equal(await tick(p,0,i!==0),'loadingPanel');
    assert.equal(await tick(p,8000,i!==0),'loadingPanel');
    assert.equal(await requestStartup(p,i===0),false);
    if(i===3) {
      await p.evaluate(()=>document.getElementById('content').outerHTML='<h3>批准记录</h3>');
      assert.equal(await tick(p,12000),'waiting');
      assert.equal(await requestStartup(p),false);
      assert.equal(await p.locator('textarea').inputValue(),'未发送');
      return;
    }
    assert.equal(await tick(p,12000,i!==0),'stalled');
    await check(p,[]);
    const loaded=p.waitForEvent('load');
    await requestStartup(p,i===0);
    await loaded;
    await fakeTime(p);
    await apply(p,all,2);
    await p.evaluate(()=>window.__museBoardReview.pulse(true,false,false));
    assert.equal(await tick(p,24000),'refreshFailed');
    assert.equal(await p.evaluate(()=>window.__museBoardReview.recover(2,Date.now()+2000,true,false)),false);
    await p.evaluate(()=>document.getElementById('content').outerHTML='<h3>批准记录</h3>');
    assert.equal(await tick(p,4000),'waiting');
  }));
  await Promise.all(startupPages.map(p=>p.close()));
  const guarded = await start(emptyPanel+'<main><textarea>草稿</textarea></main>');
  await fakeTime(guarded);
  await apply(guarded,all,1);
  await tick(guarded,0);
  assert.equal(await tick(guarded,24000),'holdDraft');
  assert.equal(await requestStartup(guarded),false);
  for (const html of ['<progress></progress>', '<button>停止生成</button>', '<div contenteditable="true">未发送</div>',
    '<input type="password">','<dialog open></dialog>', '<div data-uploading="true"></div>']) {
    await guarded.evaluate(html=>document.querySelector('main').innerHTML=html,html);
    assert.equal(await requestStartup(guarded),false,html);
  }
  await guarded.evaluate(()=>document.querySelector('main').innerHTML='<textarea></textarea>');
  await guarded.locator('textarea').click();
  assert.equal(await tick(guarded,65000,false),'holdForeground');
  assert.equal(await requestStartup(guarded,true),false);
  assert.equal(await tick(guarded,4000,true),'stalled');
  // Data arrived between the native check and the reload callback.
  await guarded.evaluate(()=>document.getElementById('content').outerHTML='<h3>批准记录</h3>');
  assert.equal(await requestStartup(guarded),false);
  await guarded.close();
  console.log('PASS first load: 3 stalled pages reload once, 1 ready page untouched, draft and refresh race protected');
  // A stuck background panel may be remounted once even with a draft. Never
  // reload that page. A visible empty history counts as mounted, not busy.
  const remount = await start(emptyPanel+'<main><textarea>尚未发出</textarea></main>');
  await fakeTime(remount);
  await remount.evaluate(()=>{
    for(const btn of document.querySelectorAll('nav button')) btn.onclick=()=>{
      for(const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed',String(b===btn));
      const panel=document.querySelector('#content');
      panel.innerHTML=btn.getAttribute('aria-label')==='批准'?'<div>暂无批准记录</div>':'动态内容';
      panel.removeAttribute('aria-busy');
    };
  });
  await apply(remount,all,1);
  assert.equal(await tick(remount,0),'loadingPanel');
  assert.equal(await tick(remount,12000),'opening');
  await tick(remount,4000);
  assert.equal(await tick(remount,4000),'waiting');
  assert.equal(await tick(remount,60000),'holdDraft');
  assert.equal(await requestStartup(remount),false);
  assert.equal(await remount.locator('textarea').inputValue(),'尚未发出');
  await check(remount,[[undefined,''],[undefined,'']]);
  await remount.close();
  const shellBusy = await start(emptyPanel+'<main></main>');
  await fakeTime(shellBusy);
  const content = html => shellBusy.locator('main').evaluate((el,html)=>el.innerHTML=html,html);
  await content('<header><progress value="12" max="100"></progress></header>'+
    '<div data-request-id="previous" data-status="completed">旧任务</div>'+
    '<div data-testid="history"><div data-approval-id="past">已批准</div></div>'+
    '<div hidden><progress></progress></div><input type="search" value="示例"><input readonly value="示例">'+
    '<article><video></video><div role="progressbar"></div></article>');
  await apply(shellBusy,all,1);
  assert.equal(await tick(shellBusy,0,false),'loadingPanel');
  assert.equal(await tick(shellBusy,12000,false),'loadingPanel');
  assert.equal(await tick(shellBusy,12000,false),'stalled');
  await check(shellBusy,[]);
  for(const [html,status] of [
    ['<textarea>草稿</textarea>','holdDraft'],
    ['<div data-testid="composer"><progress></progress></div>','holdUpload'],
    ['<button>停止生成</button>','holdTask'],
    ['<dialog open>弹窗</dialog>','holdDialog'],
    ['<div data-request-id="current" data-status="pending">待处理</div>','holdRequest'],
    ['<div role="progressbar" aria-valuenow="35"></div>','holdProgress'],
    ['<input type="file"><button>移除附件</button>','holdUpload']]) {
    await content(html);
    assert.equal(await tick(shellBusy,4000,false),status,html);
    assert.equal(await requestStartup(shellBusy,true),false,html);
  }
  await content('');
  assert.equal(await tick(shellBusy,4000,false),'stalled');
  await check(shellBusy,[]);
  await shellBusy.close();
  console.log('PASS parked panel remount, draft preserved, empty history, passive loaders, distinct hold reasons');
  // A page can lose its panel long after the one-shot startup check succeeded.
  const readyPanel = '<aside><header><span>示例</span><span>空闲中</span></header>'+selectedShield+
    '<div id="content"><h3>批准记录</h3></div></aside><main></main>';
  const runtimePulse = (p,ms,background=true,cooling=false) => p.evaluate(({ms,background,cooling})=>{
    window.time += ms;
    window.__museBoardReview.pulse(background,false,false,cooling);
    return window.__museBoardReview.status;
  },{ms,background,cooling});
  const runtimeReload = (p,foreground=false) => p.evaluate(front=>
    window.__museBoardReview.recover(1, Date.now()+2000, false, front),foreground);
  // Completed receipts age independently. The avatar can stay idle even
  // while every minute changes at least one string on the mounted panel.
  const ages = ['已允许一次','已允许本次会话','已允许这项任务','超时','已允许'];
  const clocks = await start(readyPanel.replace('</h3>', '</h3>'+ages.map(x=>'<p>'+x+' · 刚刚</p>').join('')));
  await fakeTime(clocks);
  await apply(clocks,all,1);
  await runtimePulse(clocks,0);
  for (let n=1;n<=5;n++) {
    await clocks.locator('p').nth(n-1).evaluate((el,i)=>el.textContent=el.textContent.replace('刚刚',i+'分钟前'),n);
    await runtimePulse(clocks,12000);
  }
  assert.equal(await clocks.evaluate(()=>window.__museBoardReview.status),'idleCheck');
  assert.equal(await runtimePulse(clocks,32000),'idleStalled');
  await clocks.locator('#content').evaluate((el,html)=>el.insertAdjacentHTML('afterbegin',html),
    '<h3>需要审核</h3>'+make('late-pending',web,'允许一次','拒绝'));
  assert.equal(await runtimeReload(clocks),false);
  await clocks.close();
  const wrapped = await start('<div><div><header>示例 空闲中</header>'+selectedShield+
    '</div><section aria-label="批准记录"><h3>批准记录</h3></section></div>');
  await fakeTime(wrapped);
  await apply(wrapped,all,1);
  await runtimePulse(wrapped,0);
  assert.equal(await runtimePulse(wrapped,60000),'idleCheck');
  assert.equal(await runtimePulse(wrapped,32000),'idleStalled');
  await wrapped.locator('section').evaluate(el=>el.setAttribute('role','log'));
  assert.equal(await runtimeReload(wrapped),false);
  await wrapped.close();
  const moved = await start(readyPanel);
  await fakeTime(moved);
  await apply(moved,all,1);
  await moved.evaluate(()=>{
    window.moves=0;
    document.addEventListener('mousemove',e=>{
      if(e.target.closest?.('nav') && !e.isTrusted && e.buttons===0) {
        window.moves++;
        document.querySelector('header').innerText='示例 已连接';
      }
    });
  });
  await runtimePulse(moved,0);
  await runtimePulse(moved,4000);
  assert.equal(await moved.evaluate(()=>window.moves),0);
  await runtimePulse(moved,4000);
  await runtimePulse(moved,4000);
  assert.deepEqual(await moved.evaluate(()=>[window.moves,window.__museBoardReview.connected]),[1,true]);
  await runtimePulse(moved,96000);
  await check(moved,[]);
  await moved.close();
  // No soft nudge from the foreground, during cooldown, while the host
  // disallows panel work, or after a new task or dialog appears.
  const parked = await start(readyPanel);
  await fakeTime(parked);
  await apply(parked,all,1);
  await parked.evaluate(()=>{
    window.moves=0;
    document.addEventListener('mousemove',e=>{ if(e.target.closest?.('nav')) window.moves++; });
  });
  const stepIdle = (background,allow,cooldown,html='')=>parked.evaluate(([background,allow,cooldown,html])=>{
    document.querySelector('main').innerHTML=html;
    window.time+=allow && background ? 4000 : 8000;
    window.__museBoardReview.pulse(background,false,false,cooldown,'',allow);
    return window.moves;
  },[background,allow,cooldown,html]);
  assert.equal(await stepIdle(false,true,false),0);
  assert.equal(await stepIdle(false,true,false),0);
  assert.equal(await stepIdle(true,false,false),0);
  assert.equal(await stepIdle(true,false,false),0);
  assert.equal(await stepIdle(true,true,true),0);
  for(const html of ['<dialog open></dialog>','<button>停止生成</button>','<div data-uploading="true"></div>',
      '<div data-request-id="new" data-status="pending">待处理</div>']) {
    assert.equal(await stepIdle(true,true,false,html),0);
  }
  assert.equal(await stepIdle(true,true,false),1);
  assert.equal(await stepIdle(true,true,false),1);
  await check(parked,[]);
  await parked.close();
  console.log('PASS mounted idle wake, changing receipt ages, wrapped panel and protected pages');
  const runtime = await start(readyPanel);
  await fakeTime(runtime);
  await apply(runtime,all,1);
  assert.equal(await runtimePulse(runtime,0),'waiting');
  await runtime.locator('#content').evaluate(el=>el.innerHTML='<div role="progressbar"></div>');
  assert.equal(await runtimePulse(runtime,4000),'loadingPanel');
  assert.equal(await runtimePulse(runtime,12000),'loadingPanel');
  await check(runtime,[[undefined,'']]);
  assert.equal(await runtimePulse(runtime,10000),'panelStalled');
  assert.equal(await requestStartup(runtime),false);
  assert.equal(await runtimeReload(runtime,true),false);
  await runtime.locator('#content').evaluate(el=>el.innerHTML='<h3>批准记录</h3>');
  assert.equal(await runtimeReload(runtime),false);
  assert.equal(await runtimePulse(runtime,4000),'waiting');
  await runtime.locator('#content').evaluate(el=>el.replaceChildren());
  assert.equal(await runtimePulse(runtime,4000),'loadingPanel');
  assert.equal(await runtimePulse(runtime,24000),'panelStalled');
  const beforeDocument = await runtime.evaluate(()=>window.__museBoardReview.documentStart);
  const recovered=runtime.waitForEvent('load');
  await runtimeReload(runtime);
  await recovered;
  await fakeTime(runtime);
  await apply(runtime,all,2);
  assert.equal(await runtimePulse(runtime,0),'waiting');
  const afterDocument = await runtime.evaluate(()=>window.__museBoardReview.documentStart);
  assert.notEqual(afterDocument,beforeDocument);
  await apply(runtime,all,3);
  assert.equal(await runtime.evaluate(()=>window.__museBoardReview.documentStart),afterDocument);
  const sample = (phase,ms=4000,allow=true)=>runtime.evaluate(({phase,ms,allow})=>{
    window.time+=ms;
    const s=window.__museBoardReview;
    s.pulse(true,false,false,Boolean(phase),phase,allow);
    return [s.displayStatus,s.connected];
  },{phase,ms,allow});
  assert.deepEqual(await sample('verifyingReload'),['verifyingReload',false]);
  await runtime.locator('header').evaluate(el=>el.textContent='示例 已连接');
  assert.deepEqual(await sample('checkingConnection'),['checkingConnection',true]);
  await runtime.locator('header').evaluate(el=>el.textContent='示例 空闲中');
  assert.deepEqual(await sample(''),['idleWatching',false]);
  assert.deepEqual(await sample('',60000,false),['idleCheck',false]);
  await check(runtime,[]);
  // A real panel failure still reports the specific reasons that block a reload.
  await runtime.locator('#content').evaluate(el=>el.replaceChildren());
  assert.deepEqual(await sample(''),['loadingPanel',false]);
  await runtime.locator('main').evaluate(el=>el.innerHTML='<textarea>草稿</textarea><progress></progress>');
  assert.deepEqual(await sample('',32000),['holdDraft',false]);
  assert.equal(await runtimeReload(runtime),false);
  await runtime.locator('main').evaluate(el=>el.innerHTML='<button>停止生成</button>');
  assert.deepEqual(await sample('checkingConnection'),['holdTask',false]);
  assert.equal(await runtimeReload(runtime),false);
  await runtime.close();
  // An idle connection with a draft reports why recovery is held. Preserve
  // the editor without reloading the page or remounting a completed panel.
  const draftPage = await start(readyPanel.replace('<span>示例</span><span>空闲中</span>', '示例 空闲中')
    .replace('</h3>', '</h3><p id="age">已允许 · 1分钟前</p>') + '<textarea>保留这段草稿</textarea>');
  await fakeTime(draftPage);
  await apply(draftPage,all,1);
  assert.equal(await runtimePulse(draftPage,0),'waiting');
  await draftPage.locator('#age').evaluate(el=>el.textContent='已允许 · 2分钟前');
  for (const ms of [60000,32000,4000,600000]) {
    assert.equal(await runtimePulse(draftPage,ms),'holdDraft');
    assert.equal(await runtimeReload(draftPage),false);
  }
  await check(draftPage,[]);
  assert.equal(await draftPage.locator('button[aria-label="批准"]').getAttribute('aria-pressed'),'true');
  assert.equal(await draftPage.locator('textarea').inputValue(),'保留这段草稿');
  await draftPage.close();
  const busySidebar = await start(emptyPanel + '<div aria-label="正在加载旁聊" aria-busy="true"><div role="progressbar"></div></div>' +
    '<div aria-label="正在加载状态详情" aria-busy="true"></div><main></main>');
  await fakeTime(busySidebar);
  await apply(busySidebar,all,1);
  assert.equal(await tick(busySidebar,0),'loadingPanel');
  assert.equal(await tick(busySidebar,24000),'stalled');
  for (const [html,expected] of [
    ['<progress></progress>','holdProgress'],
    ['<div aria-label="正在加载旁聊"><progress max="100" value="34"></progress></div>','holdProgress'],
    ['<div aria-label="正在加载旁聊"><div role="progressbar" aria-label="正在上传"></div></div>','holdUpload'],
    ['<textarea>保留</textarea>','holdDraft'],
    ['<button>停止生成</button>','holdTask'],
  ]) {
    await busySidebar.locator('main').evaluate((el,s)=>el.innerHTML=s,html);
    assert.equal(await tick(busySidebar,4000),expected);
    assert.equal(await requestStartup(busySidebar),false);
  }
  await busySidebar.locator('main').evaluate(el=>el.replaceChildren());
  const sidebarLoaded = busySidebar.waitForEvent('load');
  await requestStartup(busySidebar);
  await sidebarLoaded;
  await busySidebar.close();
  console.log('PASS combined idle label, preserved draft, passive sidebar and real busy guards');
  // Both the selected and the parked account can show a stalled status skeleton
  // and a historical file preview. Neither is an upload or an active reply.
  const skeleton = '<div aria-label="正在加载状态详情" aria-busy="true"></div>';
  const previewHTML = '<main><section aria-label="聊天消息">' +
    '<div><button><span role="progressbar" aria-label="正在加载"></span>项目概要 MD</button><button>回复</button></div>' +
    '<div><button disabled aria-label="打开生成的图片示例.jpg" aria-busy="true"></button></div>' +
    '</section><div id="extra"></div></main>';
  const blockedPanel = '<div aria-label="正在加载旁聊" aria-busy="true"></div>' +
    '<aside><header>示例 空闲中</header>'+selectedShield+skeleton+'</aside>'+previewHTML;
  for (const background of [false,true]) {
    const page=await start(blockedPanel);
    await fakeTime(page);
    await apply(page,all,1);
    assert.equal(await tick(page,0,background),'loadingPanel');
    assert.equal(await tick(page,24000,background),'stalled');
    for(const [html,reason] of [
      ['<textarea>本地草稿</textarea>','holdDraft'],
      ['<div data-testid="composer"><button aria-busy="true">示例 MD</button></div>','holdUpload'],
      ['<button>停止生成</button>','holdTask'],
      ['<button>允许一次</button>','holdRequest'],
      ['<dialog open>确认</dialog>','holdDialog'],
      ['<div aria-label="聊天消息"><button>日报 MD<progress value="0.5"></progress></button></div>','holdProgress'],
      ['<div aria-label="聊天消息"><button>日报 MD<span role="progressbar" aria-label="正在上传"></span></button></div>','holdUpload'],
      ['<div aria-label="聊天消息"><button aria-busy="true">生成中</button></div>','holdProgress'],
      ['<button aria-busy="true">消息 MD</button>','holdProgress'],
      ['<div role="progressbar" aria-label="正在加载"></div>','holdProgress'],
    ]) {
      await page.locator('#extra').evaluate((el,html)=>el.innerHTML=html,html);
      assert.equal(await tick(page,4000,background),reason,html);
      assert.equal(await requestStartup(page,!background),false);
    }
    await page.locator('#extra').evaluate(el=>el.replaceChildren());
    assert.equal(await tick(page,4000,background),'stalled');
    await check(page,[]);
    const loaded=page.waitForEvent('load');
    await requestStartup(page,!background);
    await loaded;
    await page.close();
  }
  const interrupted = await start(blockedPanel);
  await fakeTime(interrupted);
  await apply(interrupted,all,1);
  assert.equal(await runtimePulse(interrupted,0,false),'loadingPanel');
  assert.equal(await runtimePulse(interrupted,32000,false),'viewStalled');
  await interrupted.locator('header').click();
  assert.equal(await requestStartup(interrupted,true),false);
  assert.equal(await runtimePulse(interrupted,64000,false),'holdForeground');
  assert.equal(await runtimePulse(interrupted,4000,true),'panelStalled');
  await interrupted.close();
  const stuck = await start(blockedPanel);
  await fakeTime(stuck);
  await apply(stuck,all,1);
  await stuck.evaluate(()=>{
    window.moves=0;
    document.addEventListener('mousemove',()=>window.moves++);
  });
  assert.equal(await runtimePulse(stuck,0),'loadingPanel');
  assert.equal(await runtimePulse(stuck,8000),'loadingPanel');
  assert.equal(await stuck.evaluate(()=>window.moves),1);
  assert.equal(await runtimePulse(stuck,24000,false),'viewStalled');
  assert.equal(await runtimeReload(stuck,true),false);
  assert.equal(await stuck.evaluate(()=>window.__museBoardReview.recover(1,Date.now()+2000,true,false)),false);
  await stuck.locator('aside').evaluate(el=>el.insertAdjacentHTML('beforeend','<h3>批准记录</h3>'));
  assert.equal(await requestStartup(stuck,true),false);
  assert.equal(await runtimePulse(stuck,4000,false),'waiting');
  await stuck.locator('h3').evaluate(el=>el.remove());
  assert.equal(await runtimePulse(stuck,4000,false),'loadingPanel');
  assert.equal(await runtimePulse(stuck,32000,false),'viewStalled');
  await check(stuck,[]);
  const visibleLoaded=stuck.waitForEvent('load');
  await requestStartup(stuck,true);
  await visibleLoaded;
  await stuck.close();
  console.log('PASS idle shield with history previews, selected account fallback, guards and late content');
  // A heading may arrive before the rest of the panel. A visible loader
  // alongside it is evidence of a fault even after long healthy standby.
  const partial = await start(readyPanel);
  await fakeTime(partial);
  await apply(partial,all,1);
  await partial.locator('header').evaluate(el=>el.textContent='示例 已连接');
  for (const ms of [0,120000]) assert.equal(await runtimePulse(partial,ms),'waiting');
  await partial.locator('header').evaluate(el=>el.textContent='示例 空闲中');
  await partial.locator('#content').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),skeleton);
  assert.equal(await runtimePulse(partial,4000),'waiting');
  assert.equal(await runtimePulse(partial,60000),'idleCheck');
  assert.equal(await runtimeReload(partial),false);
  assert.equal(await runtimePulse(partial,32000),'idleStalled');
  // Removing the loader between a native status report and the callback
  // must veto a pending reload even when visible text has not changed.
  await partial.locator('[aria-label="正在加载状态详情"]').evaluate(el=>el.remove());
  assert.equal(await runtimeReload(partial),false);
  assert.equal(await runtimePulse(partial,4000),'waiting');
  await partial.locator('#content').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),skeleton);
  assert.equal(await runtimePulse(partial,4000),'waiting');
  assert.equal(await runtimePulse(partial,60000),'idleCheck');
  assert.equal(await runtimePulse(partial,32000),'idleStalled');
  const partialLoaded = partial.waitForEvent('load');
  await runtimeReload(partial);
  await partialLoaded;
  await partial.close();
  console.log('PASS partial panel after healthy standby, late loader removal and guarded reload');
  const frozen = await start('<aside><header>空闲中</header>'+tabs+'<div>动态</div></aside><main></main>');
  await fakeTime(frozen);
  await apply(frozen,all,1);
  for (const ms of [0,12000,12000,4000,60000,32000]) await runtimePulse(frozen,ms);
  assert.equal(await runtimePulse(frozen,4000),'idleStalled');
  assert.equal(await frozen.evaluate(()=>clicks.length),3);
  assert.equal(await runtimeReload(frozen,true),false);
  assert.equal(await runtimePulse(frozen,4000,true,true),'cooldown');
  assert.equal(await runtimeReload(frozen),false);
  assert.equal(await runtimePulse(frozen,4000),'idleStalled');
  for (const html of ['<textarea>未发送</textarea>','<div data-uploading="true"></div>',
    '<button>停止生成</button>', '<dialog open></dialog>', '<div data-request-id="now" data-status="pending">待处理</div>',
    '<button>允许一次</button>', '<progress></progress>']) {
    await frozen.locator('main').evaluate((el,html)=>el.innerHTML=html,html);
    assert.equal(await runtimeReload(frozen),false,html);
  }
  await frozen.locator('main').evaluate(el=>el.replaceChildren());
  await frozen.locator('header').evaluate(el=>el.textContent='努力工作中');
  assert.equal(await runtimeReload(frozen),false);
  await frozen.locator('header').evaluate(el=>el.textContent='空闲中');
  const unfreeze = frozen.waitForEvent('load');
  await runtimeReload(frozen);
  await unfreeze;
  await frozen.close();
  // A line of chat saying '空闲中' must not be used as an avatar status.
  const healthy = await start(readyPanel.replace('<span>空闲中</span>','<span>已连接</span>')
    +'<article>空闲中</article>');
  await fakeTime(healthy);
  await apply(healthy,all,1);
  for (const ms of [0,60000,32000,600000]) {
    assert.equal(await runtimePulse(healthy,ms),'waiting');
    assert.equal(await runtimeReload(healthy),false);
  }
  await check(healthy,[]);
  await healthy.close();
  // A fresh document can still be empty after the initial permitted reload.
  const again = await start(emptyPanel);
  await fakeTime(again);
  await apply(again,all,1);
  assert.equal(await runtimePulse(again,0,true,true),'loadingPanel');
  assert.equal(await runtimePulse(again,24000,true,true),'refreshFailed');
  assert.equal(await runtimePulse(again,80000,true,true),'cooldown');
  assert.equal(await runtimeReload(again),false);
  assert.equal(await runtimePulse(again,500000),'panelStalled');
  await again.locator('header').evaluate(el=>el.innerText='正在生成');
  assert.equal(await runtimeReload(again),false);
  assert.equal(await runtimePulse(again,4000),'holdTask');
  await again.close();
  console.log('PASS runtime panel loss, unresponsive Activity switcher, active/foreground guards, late data, cooldown, reinjection');
  const roleTabs = await start('<aside>'+tabs.replaceAll('aria-pressed','role="tab" aria-selected').replaceAll('aria-label','title')+'</aside>');
  await roleTabs.evaluate(()=>{window.time=Date.now();Date.now=()=>window.time;});
  await apply(roleTabs,all,1);
  for (let i=0;i<8;i++) await tick(roleTabs, 4000);
  assert.equal(await roleTabs.evaluate(()=>clicks.length),3);
  assert.equal(await roleTabs.evaluate(()=>window.__museBoardReview.status),'notReady');
  console.log('PASS Activity to Approval, manual override, reconnect, draft/upload/task guards, reload, backoff, stop');
  // Native panels may render a pending browser card directly before receipts,
  // without the old pending heading or the inline-card test identifier.
  const approvalTabs = tabs.replace('aria-pressed="true" aria-label="动态"', 'aria-pressed="false" aria-label="动态"')
    .replace('aria-pressed="false" aria-label="批准"', 'aria-pressed="true" aria-label="批准"');
  const screenshotTask = '出入境102城发布核查，先查重。已有则只报链接/状态，绝不重复发布。';
  for (const config of [{browser:true}, {simple:true}]) {
    for (const plain of [false, true]) {
      const card = make('headingless',heading,'使用浏览器','不使用',details+screenshotTask);
      const historyCard = make('headingless-history',heading,'使用浏览器','不使用',details);
      const body = card+'<h3>批准记录</h3>'+historyCard;
      const html = plain ? '<div data-hatch-status-panel-card><header>已连接</header>'+approvalTabs+'<div>'+body+'</div></div>' :
        '<aside><header>已连接</header>'+approvalTabs+body+'</aside>';
      const p = await start(html+'<textarea>保留草稿</textarea>');
      await apply(p,config,1);
      await p.waitForFunction(()=>window.__museBoardReview.clicks===1);
      await check(p,[['headingless','使用浏览器']]);
      await p.waitForTimeout(450);
      assert.equal(await p.locator('textarea').inputValue(),'保留草稿');
      assert.equal(await p.evaluate(()=>window.__museBoardReview.clicks),1);
      await p.close();
    }
    const collapsedPanel = await start('<aside><header>已连接</header>'+approvalTabs+
      '<section data-request-id="headingless-closed">'+closed+'</section><h3>批准记录</h3></aside>');
    await collapsedPanel.locator('[data-request-id="headingless-closed"] button').evaluate((el,html)=>{
      el.onclick=()=>el.parentElement.outerHTML=html;
    },make('headingless-closed',heading,'使用浏览器','不使用',details));
    await apply(collapsedPanel,config,1);
    await collapsedPanel.waitForFunction(()=>window.__museBoardReview.clicks===1);
    assert.deepEqual(await collapsedPanel.evaluate(()=>clicks.map(c=>c[1]==='使用浏览器'?'使用浏览器':'展开')),['展开','使用浏览器']);
    await collapsedPanel.close();
  }
  for (const [prefix,card,suffix] of [
    [approvalTabs,make('danger',heading,'使用浏览器','不使用',details+'确认支付'),'<h3>批准记录</h3>'],
    [tabs,make('activity',heading,'使用浏览器','不使用',details),'<h3>批准记录</h3>'],
    [approvalTabs+'<h3>批准记录</h3>',make('old',heading,'使用浏览器','不使用',details),''],
    ['',make('unverified',heading,'使用浏览器','不使用',details),'<h3>批准记录</h3>'],
    [approvalTabs,'<div aria-label="聊天消息">'+make('chat',heading,'使用浏览器','不使用',details)+'</div>','<h3>批准记录</h3>'],
  ]) {
    const p=await start('<aside><header>已连接</header>'+prefix+card+suffix+'</aside>');
    await apply(p,{simple:true,recoveryAllowed:false},1);
    await p.waitForTimeout(450);
    await check(p,[]);
    await p.close();
  }
  console.log('PASS headingless native browser cards, expanded and collapsed, both policies, receipts and chat guards');
  const sidebar = await start('<aside><section aria-label="需要审核"><h3>需要审核</h3>' +
    make('opened',heading,'使用浏览器','不使用',details) +
    '<section data-request-id="closed">'+closed+'</section></section>' +
    '<section aria-label="批准记录"><h3>批准记录</h3>'+closed+'</section></aside>');
  await sidebar.locator('[data-request-id="closed"] button').evaluate((el,html)=>{
    el.onclick = () => el.parentElement.outerHTML = html;
  },make('closed',heading,'使用浏览器','不使用',details));
  await apply(sidebar,{browser:true},1);
  await sidebar.waitForTimeout(1800);
  assert.deepEqual(await sidebar.evaluate(()=>clicks.map(([id,name])=>[id,name==='使用浏览器' ? name : '展开'])),
    [['opened','使用浏览器'],['closed','展开'],['closed','使用浏览器']]);
  assert.equal(await sidebar.evaluate(()=>window.__museBoardReview.clicks),2);
  const manual = await start('<aside><h3>需要审核</h3>'+make('manual',heading,'使用浏览器','不使用','确认支付')+'</aside>');
  await apply(manual,{browser:true},1);
  await manual.waitForFunction(()=>window.__museBoardReview.status === 'manual');
  await check(manual,[]);
  assert.equal(await manual.evaluate(()=>window.__museBoardReview.paymentMention), true);
  const manualOnOtherTab = async disabled => {
    const tabHtml = disabled
      ? tabs.replace('aria-label="批准"','aria-label="批准" disabled')
      : tabs;
    const page = await start('<aside><header>空闲中</header>'+tabHtml+
      '<div id="panel">动态</div><div data-testid="hatch-inline-approval-card">'+
      make('inline-manual',heading,'使用浏览器','不使用','确认支付')+'</div></aside>');
    await page.evaluate(()=>{
      for(const btn of document.querySelectorAll('nav button')) btn.onclick=()=>{
        for(const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed',String(b===btn));
        document.querySelector('#panel').textContent=btn.getAttribute('aria-label');
      };
    });
    await apply(page,{browser:true},1);
    await page.waitForFunction(()=>window.__museBoardReview.status === 'manual');
    assert.equal(await page.evaluate(()=>window.__museBoardReview.paymentMention),true);
    assert.equal(await page.evaluate(()=>window.clicks.length),0);
    return page;
  };
  const manualOpening = await manualOnOtherTab(false);
  await manualOpening.locator('button[aria-label="动态"]').click();
  assert.equal(await tick(manualOpening,4000),'manual');
  assert.equal(await manualOpening.evaluate(()=>window.clicks.length),1);
  await manualOpening.close();
  const manualBlockedTab = await manualOnOtherTab(true);
  await tick(manualBlockedTab,4000);
  assert.equal(await manualBlockedTab.evaluate(()=>window.__museBoardReview.status),'manual');
  assert.equal(await manualBlockedTab.evaluate(()=>window.clicks.length),0);
  await manualBlockedTab.close();
  const choiceOnOtherTab = await start('<aside><header>空闲中</header>'+tabs+
    '<div id="panel">动态</div><div data-testid="hatch-inline-approval-card">'+
    make('inline-choice',use,'使用浏览器','不使用','<input type="checkbox" checked>')+
    '</div></aside>');
  await apply(choiceOnOtherTab,{browser:true},1);
  await choiceOnOtherTab.waitForFunction(()=>window.__museBoardReview.status === 'choices');
  assert.equal(await choiceOnOtherTab.evaluate(()=>window.clicks.length),0);
  await choiceOnOtherTab.close();
  const stopList = await start('<aside><h3>需要审核</h3>'+make('stop',heading,'使用浏览器','不使用',details+'仅核对。遇到付款立即停下并报告。')+'</aside>');
  await apply(stopList,{simple:true,mode:"full"},1);
  await stopList.waitForFunction(()=>window.__museBoardReview.clicks === 1);
  await check(stopList,[['stop','使用浏览器']]);
  await stopList.locator('section').evaluate(el => el.remove());
  await stopList.waitForFunction(()=>window.__museBoardReview.paymentMention === false);
  await check(stopList,[['stop','使用浏览器']]);
  const nested = await start('<aside><h3>需要审核</h3>'+closed+'</aside>');
  await nested.locator('button').evaluate((el,html)=>{ el.onclick=()=>el.outerHTML=html; },
    make('mixed-card',heading,'使用浏览器','不使用',details+'<button>永久允许</button>'));
  await apply(nested,{web:true},1);
  await nested.waitForTimeout(500);
  await check(nested,[]);
  await apply(nested,{browser:true},2);
  await nested.waitForFunction(()=>window.__museBoardReview.status === 'manual');
  assert.equal(await nested.evaluate(()=>window.__museBoardReview.clicks),0);
  assert.equal(await nested.evaluate(()=>clicks.length),1);
  const good = make('1',use,'使用浏览器','不使用','文章002 wants to start a signed-in browser task. 联系信息 周可 任务 准备文案 <button aria-label="展开">展开</button>') +
    make('2').replace('<button>不使用</button>','<span>不使用</span>') +
    make('3',web,'允许','拒绝','首先与 example.org 分享') + make('4',web,'允许一次','拒绝') +
    make('5',receive,'接受','拒绝','文件 报告.pdf · 2.5 MB');
  const bad = [
    make('upload','允许文章002使用 Browser 上传这个文件？','允许','拒绝'),
    make('permanent',use,'永久允许','拒绝'),make('ambiguous',use,'使用浏览器','不使用','<button>始终允许</button>'),
    make('many','接受来自周可的 2 个文件？','接受','拒绝','a.doc · 2 MB'),
    make('badfiles',receive,'接受','拒绝','a.doc · 2 MB b.doc · 20 KB'),
    make('unexpected',heading,'使用浏览器','不使用','<button aria-expanded="true">额外授权</button>'),
    make('extra',heading,'使用浏览器','不使用',details+'<button>同意</button>'),
    make('payment',use,'使用浏览器','不使用','确认支付'),make('mixed',web,'使用浏览器'),
    make('multi',use+use),make('missing',use,'使用浏览器','取消'),make('expired',use,'使用浏览器','不使用','已过期'),
    make('menu',web,'允许','拒绝','','aria-haspopup="true"'), make('disabled',use,'使用浏览器','不使用','','disabled'),
    make('title',web,'允许','拒绝','','aria-label="永久允许"'),make('fake', '任务示例'+use),
    '<div hidden>'+make('hidden')+'</div>', '<div role="log">'+make('chat')+'</div>',
    '<h3>批准记录</h3>'+make('history')
  ].join('');
  const feed = '<aside><h3>需要审核</h3>'+good+bad+'</aside>'+make('outside');
  const page = await start(feed);
  await apply(page,{},1);
  await page.waitForTimeout(500);
  await check(page,[]);
  await apply(page,{browser:true},2);
  const clicks = [['1','使用浏览器'],['2','使用浏览器']];
  await page.waitForTimeout(1200);
  await check(page,clicks);
  await apply(page,{web:true,receive:true},3);
  clicks.push(['3','允许'],['4','允许一次'],['5','接受']);
  await page.waitForTimeout(1450);
  await check(page,clicks);
  await apply(page,all,4);
  await page.locator('aside').evaluate((el,html)=>el.insertAdjacentHTML('afterbegin','<h3>需要审核</h3>'+html),make('1') + make('new'));
  clicks.push(['new','使用浏览器']);
  await page.waitForTimeout(850);
  await check(page,clicks);
  // A virtualized list may reuse the same button for a different request.
  await page.locator('[data-request-id="new"]').evaluate(el=>el.dataset.requestId='reused');
  clicks.push(['reused','使用浏览器']);
  await page.waitForFunction(() => window.clicks.length >= 7);
  await check(page,clicks);
  await page.locator('aside').evaluate((el,html)=>el.insertAdjacentHTML('afterbegin','<h3>需要审核</h3>'+html),make('cancelled'));
  await apply(page,{},6);
  await apply(page,all,5);
  await page.locator('aside').evaluate((el,html)=>el.insertAdjacentHTML('afterbegin','<h3>需要审核</h3>'+html),make('afterOff'));
  await page.waitForTimeout(550);
  await check(page,clicks);
  await Promise.all(['https://muse.ai/login','https://other.invalid/','https://muse.ai.evil.invalid/', 'http://muse.ai/'].map(async url=>{
    const other=await start(feed,url);
    await apply(other,all,1);
    await other.waitForTimeout(550);
    await check(other,[]);
    await other.close();
  }));
  await Promise.all(Array.from({length:5},async (_,i)=>{
    const background=await start('<aside><h3>需要审核</h3></aside>');
    await apply(background,{browser:i!==3},1);
    await background.waitForTimeout(450);
    await background.locator('aside').evaluate((el,html)=>el.insertAdjacentHTML('beforeend', html),make(String(i)));
    await background.waitForTimeout(650);
    await check(background,i===3 ? [] : [[String(i),'使用浏览器']]);
  }));
  const inline = await start('<div data-testid="hatch-inline-approval-card">'+make('inline')+'</div>');
  await apply(inline,{browser:true},1);
  await inline.waitForFunction(() => window.clicks.length === 1);
  await check(inline,[['inline','使用浏览器']]);
  await check(page,clicks);
  console.log('PASS Muse review cards, deny cases, live changes, five isolated pages');
} finally { await browser.close(); }

