import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
const source=readFileSync('src-tauri/src/session_manager/muse_web_approval.js','utf8')
  .replace('__MUSE_DEFAULT_KEYWORDS__',readFileSync('src/muse-approval-keywords.json','utf8'));
const fixtures=readFileSync('tests/muse-full-approval-fixtures.js','utf8');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try {
  const page=await browser.newPage();
  await page.route('**/*',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><body></body>'}));
  await page.goto('https://muse.ai/');
  const count=await page.evaluate(({source,fixtures})=>{
    window.eval(fixtures);
    return window.runMuseFullApprovalFixtures(window.eval('('+source+')'));
  },{source,fixtures});
  assert.equal(count,27);
  console.log('PASS',count,'full-mode request types, legacy switches off, forms, direction, isolation, reuse and deduplication');
} finally {await browser.close();}
