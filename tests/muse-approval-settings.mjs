// Local desktop fixture only. No account, payment or live approval.
import assert from 'node:assert/strict';
import {readFileSync, mkdirSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {setupDesktop} from './desktop-fixture.mjs';
const screenshots = process.env.MUSE_SHOTS || '../0.12.9-beta.14/shots';
mkdirSync(screenshots, {recursive:true});
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try {
  for (const layout of ['classic','lake']) {
    const page = await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:1080}});
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.host !== 'mock.local' || url.pathname.includes('..')) return route.abort();
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      try { return route.fulfill({body:readFileSync('dist/' + file), contentType:file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'image/svg+xml'}); }
      catch { return route.abort(); }
    });
    await setupDesktop(page, true);
    await page.addInitScript(layout => {
      localStorage.setItem('muse.board.layout',layout);
      localStorage.setItem('maam_language','zh-CN');
    },layout);
    await page.goto('https://mock.local/');
    const nav = page.locator(layout === 'lake' ? '.lake-shell > nav' : '.mb-nav');
    await nav.getByRole('button',{name:'账号管理',exact:true}).click();
    await page.locator('.mb-row').first().click();
    const rules = page.getByRole('region',{name:'审批模式与拦截词',exact:true});
    const full = rules.getByRole('radio',{name:/全量审批/});
    const precise = rules.getByRole('radio',{name:/精准审批/});
    await precise.waitFor();
    assert.equal(await precise.isChecked(),true,'legacy settings start precise');
    await full.click();
    assert.equal(await page.evaluate(() => (window.ruleWrites || []).length),0,'full mode requires explicit confirmation');
    assert.equal(await precise.isChecked(),true,'a pending confirmation never looks enabled');
    await rules.getByRole('button',{name:'取消',exact:true}).click();
    assert.equal(await page.evaluate(() => (window.ruleWrites || []).length),0);
    await full.click();
    await rules.getByRole('button',{name:'确认开启全量审批',exact:true}).click();
    await rules.getByRole('status').waitFor();
    assert.equal(await page.evaluate(() => window.ruleWrites.at(-1).mode),'full');
    assert.equal(await page.locator('.mb-approval-settings input[role="switch"]').count(),0,'legacy type switches cannot contradict full mode');
    await precise.click();
    await page.waitForFunction(() => window.ruleWrites.at(-1)?.mode === 'precise');
    const keywords = rules.getByRole('textbox',{name:'拦截关键词，每行一个'});
    await keywords.fill('自定义词\nPAY\n');
    await rules.getByRole('button',{name:'保存审批规则',exact:true}).click();
    await page.waitForFunction(() => window.ruleWrites.at(-1)?.mode === 'precise');
    assert.deepEqual(await page.evaluate(() => window.ruleWrites.at(-1).keywords),['自定义词','PAY']);
    await page.screenshot({path:screenshots + '/' + layout + '-approval-rules.png',fullPage:true});
    await keywords.fill('');
    await rules.getByRole('button',{name:'保存审批规则',exact:true}).click();
    await page.waitForFunction(() => window.ruleWrites.at(-1)?.keywords.length === 0);
    await rules.getByRole('button',{name:'恢复推荐词',exact:true}).click();
    assert.notEqual(await keywords.inputValue(),'','suggested list can be restored after saving an empty list');
    assert.equal(await page.evaluate(() => window.ruleWrites.at(-1).keywords.length),0,'restoring suggestions requires an explicit save');
    await rules.getByRole('button',{name:'保存审批规则',exact:true}).click();
    await page.waitForFunction(() => window.ruleWrites.at(-1)?.keywords.length > 0);
    assert.deepEqual(await page.evaluate(() => window.approvalWrites || []),[],'editing mode must not turn on approval scopes');
    await page.locator('.mb-row').nth(1).click();
    assert.equal(await page.getByRole('radio',{name:/精准审批/}).isChecked(),true,'other account stays precise');
    assert.notEqual(await page.getByRole('textbox',{name:'拦截关键词，每行一个'}).inputValue(),'','other account keeps defaults');
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log('PASS both layouts, saved mode state, explicit full-mode confirmation, editable and empty keywords, per-account isolation and legacy scope preservation');
} finally { await browser.close(); }
