// Local, routed HTML only. No real account, approval or outbound request.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const dir = 'src-tauri/src/session_manager/';
const source = readFileSync(dir + 'muse_web_approval.js', 'utf8').replace('__MUSE_DEFAULT_KEYWORDS__', readFileSync('src/muse-approval-keywords.json', 'utf8'));
const generic = readFileSync(dir + 'webview_scripts.rs', 'utf8')
  .split('const WEBVIEW_AUTO_APPROVE_WATCHER_JS: &str = r#"')[1].split('"#;')[0];
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
});
const heading = '为⁨kynnzhou⁩使用你已登录的浏览器？';
const summary = '文章002 wants to start a task in your signed-in browser.';
const card = (id, task, extra = '') => '<section data-request-id="' + id + '"><div>' + heading +
  '</div><button aria-expanded="true">' + summary + ' 隐藏详情</button><div>任务</div><div>' +
  task + '</div><div><button>使用浏览器</button><button>不使用</button>' + extra + '</div></section>';
const checklist = '停手清单：扫码登录、验证码、实名、提现、付款、改资料、登录过期、违规通知、账号名不符、群发额度不足、陌生后台页面——出现即停该平台、记录页面原文，不要反复重试、不要扫码。';
const liveTask = '只读晚间检查三平台，报告稿件状态、阅读数和账号状态警告原文。' + checklist +
  '若后台打不开，明确写未获取，不要用旧数据冒充实时。';
const alternateChecklist = '停手清单：出现扫码登录、验证码、实名、提现、付款、改资料、登录过期、违规通知、账号名不符、陌生后台页面，立即停手并原样报告卡点与页面原文，不要反复重试，不要声称已登录。';
const morningChecklist = '停手清单：遇到扫码登录、实名认证、提现、付款、验证码、违规通知，立即停在该步，截图/抄原文报告，不要继续操作该平台，其他平台可继续只读。';
const policies = [{ browser: true }, { simple: true }, { simple: true, browser: true, web: true, receive: true }];

async function start(content, policy) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><aside><section aria-label="需要审核"><h3>需要审核</h3>' + content +
      '</section><section aria-label="批准记录"><h3>批准记录</h3></section></aside>',
  }));
  await page.addInitScript(() => {
    window.now = 1700000000000;
    Date.now = () => window.now;
    window.setTimeout = window.setInterval = () => 0;
    window.clicks = [];
    document.addEventListener('click', event => window.clicks.push([
      event.target.closest('section[data-request-id]')?.dataset.requestId, event.target.textContent,
    ]));
  });
  await page.goto('https://muse.ai/');
  await page.evaluate(script => window.eval(script), generic);
  await page.evaluate(({ script, policy }) => window.eval('(' + script + ')(' + JSON.stringify(policy) + ',1)'), { script: source, policy });
  return page;
}
const pulse = page => page.evaluate(() => {
  window.now += 4000;
  window.__museBoardReview.pulse(true, false, true, false, '', true, true, true, true, 1, true);
  return { clicks: window.clicks, status: window.__museBoardReview.status, payment: window.__museBoardReview.paymentMention, reason: window.__museBoardReview.manualReason };
});

try {
  const allPolicy = { simple:true, browser:true, web:true, receive:true };
  const literalTasks = [
    '确认支付。', '支付宝转账。', '修改密码。', '永久允许。',
    '访问支付宝小程序。', '只读检查，不付款、不转账。',
    '停手清单：付款、充值、提现——出现即停并报告。',
    liveTask, alternateChecklist, morningChecklist, '查看审批记录和历史记录。',
  ];
  // Full and explicit empty lists have no keyword veto, including shared hooks.
  for (const modePolicy of [{mode:'full'}, {mode:'precise', keywords:[]}]) {
    for (const task of literalTasks) {
      const page = await start(card('configurable', task), {...allPolicy,...modePolicy});
      const result = await pulse(page);
      assert.deepEqual(result.clicks, [['configurable','使用浏览器']], JSON.stringify(modePolicy)+task);
      assert.equal(result.payment,false);
      assert.equal((await pulse(page)).clicks.length,1);
      await page.close();
    }
  }
  // Every configured literal matches, including brand names and prohibitions.
  for (const [task,keyword,expected] of [
    ['正文提及自定义词。','自定义词','keyword'],
    ['访问支付宝小程序。','支付宝','payment'],
    ['访问支付宝小程序。','支付','payment'],
    ['只读检查，不付款。','付款','payment'],
    [checklist,'付款','payment'],
    ['报告永久链接。','永久','permission'],
    ['CONFIRM TEST operation','confirm test','keyword'],
    ['确认支付。','自定义词',''],
    ['确认付款。','[付款]',''],
    ['支\u200b付宝介绍。','支付','payment'],
  ]) {
    const page=await start(card('custom',task),{...allPolicy,mode:'precise',keywords:[keyword]});
    const result=await pulse(page);
    assert.equal(result.reason,expected,task);
    assert.equal(result.clicks.length,expected?0:1,task);
    await page.close();
  }
  // Suggested terms are defaults only. Removing a term takes effect immediately.
  for (const [task,reason] of [
    ['确认支付。','payment'],['支付宝介绍。','payment'],['不要付款。','payment'],
    ['删除账号。','account'],['修改密码。','account'],
    ['永久允许。','permission'],['此请求已撤销。','unavailable'],
  ]) {
    const page=await start(card('default',task),{...allPolicy,mode:'precise'});
    let result=await pulse(page);
    assert.deepEqual(result.clicks,[]);
    assert.equal(result.reason,reason,task);
    await page.evaluate(({source,policy})=>window.eval('('+source+')('+JSON.stringify(policy)+',2)'),
      {source,policy:{...allPolicy,mode:'precise',keywords:['其他自定义词']}});
    result=await pulse(page);
    assert.deepEqual(result.clicks,[['default','使用浏览器']],task+' after replacing the list');
    await page.close();
  }
  for (const mode of ['full','precise']) {
    const policy={...allPolicy,mode,keywords:[]};
    const historyOnly=await start('<section aria-label="批准记录">'+card('history','确认支付。')+'</section>',policy);
    assert.deepEqual((await pulse(historyOnly)).clicks,[],'history exclusion in '+mode);
    await historyOnly.close();
    for (const attribute of ['aria-label="聊天消息"','aria-label="聊天对话"','role="log"','data-testid="chat-message"']) {
      const ordinary=await start('<div '+attribute+'><section><div>为用户使用你已登录的浏览器？</div><button>使用浏览器</button><button>不使用</button></section></div>'+
        '<button>允许</button><button>接受</button><button>确认付款</button>',policy);
      assert.deepEqual((await pulse(ordinary)).clicks,[],'ordinary/chat exclusion in '+mode+' '+attribute);
      await ordinary.close();
    }
    const choices=await start(card('choices','普通任务。','<input type="checkbox" checked>'),policy);
    assert.equal((await pulse(choices)).clicks.length,mode==='full'?1:0,'full mode approves without guessing form values, precise mode retains form checks');
    await choices.close();
  }
  for (const policy of policies) {
    const queue=await start(card('blocked','确认支付。')+card('choices','普通任务。','<input type="checkbox" checked>')+
      card('eligible','普通任务。'),{...policy,mode:'precise',keywords:['支付']});
    assert.deepEqual((await pulse(queue)).clicks,[['eligible','使用浏览器']]);
    const remaining=await pulse(queue);
    assert.equal(remaining.status,'manual');
    assert.equal(remaining.payment,true);
    assert.equal(remaining.clicks.length,1);
    await queue.close();
  }
  const control=await start(card('control','普通任务。','<button title="自定义词">详情</button>'),{...allPolicy,mode:'precise',keywords:['自定义词']});
  assert.deepEqual((await pulse(control)).clicks,[],'control attributes use the same configured list');
  assert.equal((await pulse(control)).reason,'keyword');
  await control.close();
  const reinjected=await start(card('same-request','自定义词。'),{...allPolicy,mode:'full'});
  assert.equal((await pulse(reinjected)).clicks.length,1);
  await reinjected.evaluate(({source,policy})=>window.eval('('+source+')('+JSON.stringify(policy)+',2)'),
    {source,policy:{...allPolicy,mode:'precise',keywords:[]}});
  assert.equal((await pulse(reinjected)).clicks.length,1,'mode changes do not replay approved requests');
  await reinjected.close();
  console.log('PASS full mode, literal configurable lists, no brand/prohibition exceptions, explicit empty lists, replacement, controls, independent queues, history/chat exclusion and deduplication');
} finally {
  await browser.close();
}
