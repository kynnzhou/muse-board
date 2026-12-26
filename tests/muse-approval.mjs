import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const dir = 'src-tauri/src/session_manager/';
const watcher = readFileSync(dir + 'muse_web_approval.js', 'utf8');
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
  await page.goto(url);
  await page.evaluate(() => {
    window.clicks = [];
    document.addEventListener('click',e => window.clicks.push([e.target.closest('section')?.dataset.requestId, e.target.textContent]),true);
    window.__maamAutoApprove = location.origin === 'https://muse.ai';
  });
  await page.addScriptTag({content:generic});
  return page;
}
const apply = (page,config,n) => page.evaluate('('+watcher+')('+JSON.stringify(config)+','+n+')');
const check = async (page,want) => assert.deepEqual(await page.evaluate(()=>window.clicks),want);
try {
  // Model the disclosure controls in Muse's pending sidebar, including bidi-isolated names.
  const heading = '为\u2068示例\u2069使用你已登录的浏览器？';
  const summary = 'Demo wants to start a signed-in browser task. 此任务来自 Muse 后台工作。';
  const details = '<button aria-expanded="true">'+summary+'<span>隐藏详情</span></button>' +
    '<dl><dt>联系信息</dt><dd>示例</dd></dl><div>任务</div><div>核对页面标题</div>';
  const closed = '<button aria-expanded="false">'+heading+' Demo wants to open a signed-in browser task in your logged-in browser. 显示批准详情</button>';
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

