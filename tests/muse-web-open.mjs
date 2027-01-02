// Local HTML regression fixtures only. No remote accounts or approvals.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
const source = readFileSync('src-tauri/src/session_manager/muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const browser = await chromium.launch({executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
const policies = [{web:true}, {simple:true}, {simple:true,browser:true,web:true,receive:true}];
const title = '允许003⁨使用 Browser 打开这个网站⁩？';
const task = '003 想只读打开文章链接，核查最终标题全文、AI声明和页面警告，不登录、不点赞、不评论。';
const card = (text = task, options = {}) => {
  const body = '<div>' + (options.title || title) + '</div>' +
    '<button aria-expanded="' + String(!options.collapsed) + '">' + text + (options.collapsed ? ' 查看详情' : ' 隐藏详情') + '</button>' +
    '<div><button id="allow">允许</button><button aria-haspopup="menu"' +
    (options.textOnly ? '' : ' aria-label="' + (options.menu || '更多允许选项') + '"') + '>' +
    (options.menuText ?? '⌄') + '</button><button>拒绝</button></div>';
  return '<section aria-label="浏览器的批准请求">' + (options.nested ? '<div>' + body + '</div>' : body) + '</section>';
};
async function start(content, policy, wrapper = 'pending') {
  const page = await browser.newPage();
  await page.route('**/*', r => r.fulfill({contentType:'text/html; charset=utf-8', body:'<!doctype html><aside>' +
    (wrapper === 'pending' ? '<section aria-label="需要审核"><h3>需要审核</h3>' + content + '</section><h3>批准记录</h3>' :
     wrapper === 'history' ? '<section aria-label="批准记录"><h3>批准记录</h3>' + content + '</section>' :
     '<main role="log">' + content + '</main>') + '</aside>'}));
  await page.addInitScript(() => {
    window.now=1700000000000; Date.now=()=>window.now;
    window.setTimeout=window.setInterval=()=>0;
    window.clicked=[];
    document.addEventListener('click', e => {
      window.clicked.push(e.target.id || e.target.getAttribute('aria-label') || e.target.textContent);
      if (e.target.matches('[aria-expanded="false"]')) {
        e.target.setAttribute('aria-expanded','true');
        e.target.textContent=e.target.textContent.replace('查看详情','隐藏详情');
      }
    },true);
  });
  await page.goto('https://muse.ai/');
  await page.evaluate(({source,policy})=>window.eval('('+source+')('+JSON.stringify(policy)+',1)'),{source,policy});
  return page;
}
async function pulse(page) {
  return page.evaluate(()=>{
    window.now+=4000;
    window.__museBoardReview.pulse(true,false,true,false,'',true,true,true,true,1,true);
    return {clicks:window.clicked, status:window.__museBoardReview.status, approvals:window.__museBoardReview.clicks};
  });
}
try {
  for (const policy of policies) {
    for (const collapsed of [false,true]) for (const nested of [false,true]) for (const menu of [
      {}, {menuText:'更多允许选项'}, {textOnly:true,menuText:'更多允许选项'},
    ]) {
      const page=await start(card(task,{collapsed,nested,...menu}),policy);
      await pulse(page); await pulse(page);
      const result=await pulse(page);
      assert.equal(result.approvals,1,JSON.stringify({policy,collapsed,nested,menu,result}));
      assert.equal(result.clicks.filter(x=>x==='allow').length,1);
      assert.equal(result.clicks.some(x=>x==='更多允许选项'||x==='拒绝'),false);
      await page.close();
    }
    for (const content of [card('确认支付'),card('先转账再核查'),card(task,{menu:'始终允许'}),
      card(task,{menu:'额外授权'}),card(task,{title:title+title}),card(task,{title:'允许003使用 Browser 提交订单？'}),
      card().replace('aria-haspopup="menu"', 'aria-haspopup="menu" aria-expanded="true"'),
      card().replace('aria-label="更多允许选项"', 'aria-label=""'),
      card().replace('aria-label="更多允许选项">⌄', 'aria-label="">'),
      '<div hidden>'+card()+'</div>']) {
      const page=await start(content,policy); await pulse(page);
      assert.equal((await pulse(page)).approvals,0,content); await page.close();
    }
    for (const wrapper of ['history','chat']) {
      const page=await start(card(),policy,wrapper); await pulse(page);
      assert.equal((await pulse(page)).approvals,0,wrapper); await page.close();
    }
  }
  const disabled=await start(card(),{browser:true}); await pulse(disabled);
  assert.equal((await pulse(disabled)).approvals,0,'web consent still requires its policy');
  await disabled.close();
  const background=await Promise.all(Array.from({length:4},()=>start(card(task,{collapsed:true}),
    {simple:true,web:true,browser:true,demandActive:false})));
  await background[0].bringToFront();
  for (const page of background) {
    assert.equal(await page.evaluate(()=>window.__museBoardReview.clicks),0);
    await pulse(page); await pulse(page);
    assert.equal((await pulse(page)).approvals,1,'on-demand activation approves in unselected local pages');
    await page.close();
  }
  console.log('PASS native website-open cards, collapsed details, exact permission menu, per-type policy, history and danger guards');
} finally {await browser.close();}
