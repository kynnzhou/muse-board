import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { setupDesktop } from './desktop-fixture.mjs';

// Use Vite's real split bundles. Bundling Board and TaskCenter together masks
// missing styles on a cold visit to Accounts. Never load remote Muse content.
const shots = process.env.MUSE_SHOTS || '../../work/account-detail-layout/shots';
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
});
try {
  for (const layout of ['classic', 'lake']) {
    for (const lang of ['zh-CN', 'en']) {
      const context = await browser.newContext({ locale: lang, viewport: { width: 1440, height: 1000 } });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const loaded = [];
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.host !== 'mock.local' || url.pathname.includes('..')) return route.abort();
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        loaded.push(file);
        try {
          return route.fulfill({ body: readFileSync('dist/' + file), contentType:
            file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'application/javascript' :
            file.endsWith('.css') ? 'text/css' : file.endsWith('.webp') ? 'image/webp' :
            file.endsWith('.png') ? 'image/png' : 'image/svg+xml' });
        } catch { return route.abort(); }
      });
      await setupDesktop(page, true);
      await page.addInitScript(({ layout, lang }) => {
        localStorage.setItem('muse.board.layout', layout);
        localStorage.setItem('maam_language', lang);
        localStorage.setItem('maam_theme_mode', lang === 'en' ? 'dark' : 'light');
      }, { layout, lang });
      await page.goto('https://mock.local/');
      const nav = name => page.locator(layout === 'lake' ? '.lake-shell > nav' : '.mb-nav')
        .getByRole('button', { name, exact: true }).click();
      await nav(lang === 'en' ? 'Accounts' : '账号管理');
      await page.locator('.mb-row').first().click();
      const select = page.getByLabel(lang === 'en' ? 'Topics per account' : '每账号话题上限');
      await select.waitFor();
      const section = select.locator('xpath=ancestor::section[1]');
      const settle = async () => {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (!(await select.isVisible())) await page.locator('.mb-row').first().click();
        await select.waitFor();
        await page.evaluate(() => Promise.all(document.getAnimations()
          .filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime))
          .map(a => a.finished.catch(() => {}))));
      };
      assert.equal(await section.evaluate(el => getComputedStyle(el).display), 'grid',
        'Account scheduling needs its own eagerly loaded layout');
      assert.ok(!loaded.some(file => file.split('/').at(-1).startsWith('TaskCenter-')),
        'Cold account detail must not depend on loading TaskCenter');
      for (const width of [1440, 1120, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 1000 });
        await settle();
        const issues = await section.evaluate(el => {
          const issues = [];
          const rect = el.getBoundingClientRect();
          const items = [...el.querySelectorAll('button,select,small,label,.mb-caption')];
          for (const child of items) {
            const r = child.getBoundingClientRect();
            if (r.left < rect.left - 1 || r.right > rect.right + 1) issues.push('outside section ' + child.textContent);
            if (child.scrollWidth > child.clientWidth + 1) issues.push('horizontal overflow ' + child.textContent);
          }
          const buttons = [...el.querySelectorAll('button')];
          for (let i = 0; i < buttons.length; i++) {
            const a = buttons[i].getBoundingClientRect();
            if (a.height < 34) issues.push('short button ' + buttons[i].textContent + ' ' + a.height + ' computed ' + getComputedStyle(buttons[i]).height);
            for (const other of buttons.slice(i + 1)) {
              const b = other.getBoundingClientRect();
              if (Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 &&
                  Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1) issues.push('overlapping buttons');
            }
          }
          const next = el.nextElementSibling;
          if (next && next.getBoundingClientRect().top < rect.bottom - 1) issues.push('overlap with login status');
          return issues;
        });
        if (issues.length) {
          await page.screenshot({ path: `${shots}/${layout}-${lang}-${width}-failure.png` });
          console.error(JSON.stringify(await page.locator('.mb-panel,.mb-detail,.mb-detail-body,.mb-account-schedule').evaluateAll(els => els.map(el => ({
            class: el.className, width: el.getBoundingClientRect().width,
            style: ['position', 'width', 'maxWidth', 'gridColumn', 'gridRow', 'gridTemplateColumns'].map(key => [key, getComputedStyle(el)[key]]),
          }))), null, 2));
        }
        assert.deepEqual(issues, [], `${layout} ${lang} width ${width}`);
        await section.screenshot({ path: `${shots}/${layout}-${lang}-${width}.png` });
      }
      // Loading TaskCenter later must not change the account controls' layout.
      await page.setViewportSize({ width: 1440, height: 1000 });
      await settle();
      const before = await section.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }));
      if (layout === 'lake') {
        await page.locator('.lake-actions').getByTitle(lang === 'en' ? 'Task queue' : '任务队列', { exact: true }).click();
        await page.locator('.lake-pop').getByRole('button', { name: lang === 'en' ? 'Task history' : '任务记录', exact: true }).click();
      } else await nav(lang === 'en' ? 'Task history' : '任务记录');
      await page.locator('.tc-center').waitFor();
      await nav(lang === 'en' ? 'Accounts' : '账号管理');
      if (!(await select.isVisible())) await page.locator('.mb-row').first().click();
      await settle();
      const after = await section.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }));
      assert.deepEqual(after, before, 'Visiting TaskCenter must not restyle the account controls');
      assert.deepEqual(errors, []);
      console.log('PASS cold account detail, narrow reflow and deferred-page independence', layout, lang);
      await context.close();
    }
  }
} finally { await browser.close(); }
