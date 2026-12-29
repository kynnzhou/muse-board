// Run against the production bundle and simulated IPC. Small windows still
// need usable inner controls even if the outer document has overflow:hidden.
import assert from 'node:assert/strict';
export async function exerciseLake(page, snap, lang) {
  const metrics = await page.context().newCDPSession(page);
  await metrics.send('Performance.enable');
  const sample = async () => {
    await metrics.send('HeapProfiler.collectGarbage');
    await page.waitForTimeout(150);
    await metrics.send('HeapProfiler.collectGarbage');
    const { metrics: values } = await metrics.send('Performance.getMetrics');
    return Object.fromEntries(values.filter(v=>['JSHeapUsedSize','Nodes','JSEventListeners'].includes(v.name)).map(v=>[v.name,v.value]));
  };
  const nav = page.locator('.lake-shell > nav > button');
  const go = async (i, selector) => {
    await nav.nth(i).evaluate(button=>button.click());
    // Debugger handles retain the entire panel after it is detached.
    await page.locator(selector).first().waitFor();
  };
  const zh = lang==='zh-CN';
  await page.emulateMedia({reducedMotion:'reduce'});
  if (zh) {
    await go(1,'#app:not([inert])'); await go(0,'.mb-row');
    if (process.env.LAKE_RETAIN_CONTROL) {
      // The negative control must trip the same budgets as the original leaking test.
      await page.evaluate(() => { window.retained = [document.querySelector('.mb-panel')]; });
    }
    const before = await sample();
    const rounds = Number(process.env.LAKE_ROUNDS || 50);
    assert.ok(Number.isSafeInteger(rounds) && rounds >= 20);
    console.log('baseline', before);
    for(let i=1;i<=rounds;i++) {
      if (process.env.LAKE_RETAIN_CONTROL) await page.evaluate(() => window.retained.push(document.querySelector('.mb-panel')));
      await go(1,'#app:not([inert])'); await go(0,'.mb-row');
      if (![20, 50, 100, 200, rounds].includes(i)) continue;
      const after = await sample();
      console.log('round', i, after);
      assert.ok(after.Nodes <= before.Nodes + 50, 'detached nodes accumulated');
      assert.ok(after.JSEventListeners <= before.JSEventListeners + 5, 'listener budget exceeded');
    }
    assert.equal(await page.locator('.lake-shell').count(),1);
    assert.equal(await page.locator('.mb-panel').count(),1);
    assert.equal(await page.evaluate(()=>document.querySelector('.mb-main').getAnimations().length),0);
    for (const count of [300, 3000]) {
      await page.evaluate(n=>{ window.largeList = n; window.thumbs = 0; }, count);
      await go(3,'.lake-gallery li');
      assert.equal(await page.locator('.lake-gallery li').count(), 96);
      await page.locator('.lake-gallery li:first-child img').waitFor();
      await page.locator('.lake-gallery li input').first().check();
      await page.evaluate(async () => {
        const rows = document.querySelectorAll('.lake-gallery li');
        for (let i=0; i<rows.length; i+=6) {
          rows[i].scrollIntoView({behavior:'instant'});
          await new Promise(requestAnimationFrame);
        }
      });
      await page.locator('.lake-gallery li').last().scrollIntoViewIfNeeded();
      await page.locator('.lake-gallery li:last-child img').waitFor();
      await page.waitForTimeout(500);
      const requests = await page.evaluate(()=>window.thumbs);
      console.log('gallery', count, 'requests', requests);
      assert.ok(requests < 80);
      assert.ok(await page.locator('.lake-gallery img').count()<40);
      assert.equal(await page.locator('.lake-gallery li:first-child img').count(), 0);
      const pager = page.locator('.asset-pages select');
      await pager.selectOption(String(Math.ceil(count/96)-1));
      await page.locator('.lake-gallery li:last-child .lake-cover[title="Lake '+count+'.webp"]').waitFor();
      await pager.selectOption('0');
      assert.ok(await page.locator('.lake-gallery li input').first().isChecked());
      await page.evaluate(()=>{window.largeList=false;});
      await go(0,'.mb-row');
    }
  }
  for (const width of [1440,1024,768,390,320]) {
    await page.setViewportSize({width,height:760});
    const top = await page.locator('.lake-top').evaluate(el=>[el.scrollWidth,el.clientWidth]);
    assert.ok(top[0]<=top[1]+1,lang+' '+width+' toolbar '+top);
    if (width===390 || width===320) {
      await page.locator('.lake-actions button').first().click();
      await page.waitForSelector('.lake-pop[open] .lake-links');
      await page.locator('.lake-links button').nth(3).click();
      await page.waitForSelector('.lake-cover');
      if (width===390) await snap('narrow-assets-'+lang);
      await page.locator('.lake-actions button').first().click();
      await page.locator('.lake-links button').nth(2).click();
      await page.waitForSelector('.lake-create');
      if (width===390) await snap('narrow-studio-'+lang);
      await page.locator('.lake-actions button').first().click();
      await page.locator('.lake-links .lake-bottom button').first().click();
      await page.waitForSelector('.settings-shell');
      await page.locator('[data-settings-tab="appearance"]').click();
      if (width===390) await snap('narrow-settings-'+lang);
      const rect = await page.locator('#settings-close-x-btn').boundingBox();
      assert.ok(rect && rect.x>=0 && rect.x+rect.width<=width, 'close button '+JSON.stringify(rect));
      await page.locator('#settings-close-x-btn').click();
      await page.waitForSelector('.settings-shell',{state:'detached'});
    }
  }
  await page.setViewportSize({width:1360,height:860});
  await go(0,'.mb-row');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await metrics.detach();
}
