import { exerciseLake } from "./lake-stress.mjs";
import { setupDesktop } from "./desktop-fixture.mjs";
import { mkdirSync } from "node:fs";
const shots = process.env.MUSE_SHOTS || "../board-shots";
mkdirSync(shots, { recursive: true });
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page.setDefaultTimeout(10000);
try {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (url.host !== "mock.local" || file.includes("..")) return route.abort();
    try {
      return route.fulfill({
        body: readFileSync("dist/" + file),
        contentType: file.endsWith("html")
          ? "text/html"
          : file.endsWith("js")
            ? "application/javascript"
            : file.endsWith(".css")
              ? "text/css"
              : file.endsWith("webp")
                ? "image/webp"
                : file.endsWith("png")
                  ? "image/png"
                  : "image/svg+xml",
      });
    } catch {
      return route.abort();
    }
  });
  await setupDesktop(page, true);
  await page.addInitScript(images => {
    const api = window.__TAURI_INTERNALS__, invoke = api.invoke;
    window.writes = [];
    const trashed = new Set();
    window.restored = [];
    api.invoke = async (cmd,args) => {
      if (cmd === 'board_workspace') {
        const {action,args:payload} = args;
        if (action === 'task_list' && window.failTasks) throw Error('read failed');
        if (action === 'task_list' && window.notifications) return window.notifications;
        if (action === 'asset_list' && window.failAssets && payload.details) throw Error('read failed');
        if (action==='asset_trash') {
          if (payload.id==='1') throw Error('busy');
          trashed.add(payload.id); return;
        }
        if (action==='asset_restore') { trashed.delete(payload.id); window.restored.push(payload.id); return; }
        if (action==='asset_list'||action==='asset_rescan') return (window.largeList ? Array(window.largeList).fill(0) : images).map((_,i)=>({id:String(i),name:'Lake '+(i+1)+'.webp', mimeType:'image/webp', sizeBytes:4096,archivedAtMs:1700000000000,sourceKind:'direct',sourceId:'muse:row-0',sourceMessageId:'image',accountUuid:'row-0'})).filter(a=>trashed.has(a.id)===!!payload.trashed);
        if (action==='asset_preview') {
          if (window.largeList && payload.thumbnail) {
            window.thumbs++;
            await new Promise(r=>setTimeout(r,25));
          }
          return images[+payload.id % images.length];
        }
        if (action==='studio_create') {
          window.writes.push(action);
          return {...payload,id:'studio-1',status:'done',assetIds:['1']};
        }
        if (action==='asset_export' || action==='task_create') window.writes.push(action);
        if (action==='employee_list') return [{id:'emp',name:'Avery',handle:'studio',avatar:1,accountId:'row-0',files:{},description:'Studio',revision:1,updatedAt:1700000000000}];
        if (action==='access_list') return {enabled:false,clients:[]};
        if (action==='access_audit'||action==='access_pending') return [];
        if (action==='remote_status') return {enabled:false};
      }
      return invoke(cmd,args);
    };
  },[1,2,3,4].map(i=>'data:image/webp;base64,'+readFileSync('src/board/art/'+i+'.webp','base64')));
  const classic = !!process.env.LAKE_BASELINE;
  const nav = name => page.locator('.lake-shell > nav').getByRole('button',{ name,exact:true }).click();
  const top = title => page.locator('.lake-top').getByTitle(title,{exact:true}).click();
  const snap = async name => { await page.waitForTimeout(250); await page.screenshot({path:shots+'/'+name+'.png'}); };
  for (const [lang,theme] of [['zh-CN','light'], ['en','dark']]) {
    await page.addInitScript(({lang,theme,classic})=>{
      localStorage.setItem('maam_language',lang);
      localStorage.setItem('maam_theme_mode',theme);
      localStorage.setItem('muse.board.layout',classic?'classic':'lake');
    },{lang,theme,classic});
    await page.goto('https://mock.local/');
    await page.locator('.mb-row').first().waitFor();
    await snap((classic?'original':'lake')+'-'+lang);
    if (!classic && process.env.LAKE_STRESS) {
      await exerciseLake(page,snap,lang);
      continue;
    }
    if (!classic && lang === 'zh-CN') {
      for (const content of ['', '部分输出']) {
        await page.evaluate(content => window.setBoardChats([{providerId:'muse', accountUuid:'row-0', messages:[
          {id:'u',role:'user',status:'done',content:'已停止的任务'},
          {id:'a',role:'assistant',status:'cancelled',content},
        ]}]), content);
        await page.locator('.mb-row[data-phase="cancelled"]').click();
        const detail = page.locator('.mb-detail');
        await detail.getByText('已取消').first().waitFor();
        if (content) await detail.getByText(content).waitFor();
        assert.doesNotMatch(await detail.innerText(), /正在等待回复/);
        await detail.getByRole('button',{name:'收起详情'}).click();
      }
      await page.evaluate(() => window.setBoardChats([]));
      for (const records of [[], [{ id:'n1', prompt:'重试结果', status:'done' }]]) {
        await page.evaluate(() => { window.failTasks = true; });
        await top('通知');
        await page.getByText('任务记录未加载').waitFor();
        assert.equal(await page.getByText('暂无通知').count(), 0);
        await page.evaluate(rows => { window.failTasks = false; window.notifications = rows; }, records);
        await page.locator('.lake-pop').getByText('重试').click();
        await page.getByText(records.length ? '重试结果' : '暂无通知').waitFor();
        await page.keyboard.press('Escape');
      }
      await page.evaluate(() => {
        window.notifications = [];
        window.failTasks = true;
        window.setBoardChats(['waiting_approval', 'error'].map((status,i) => ({
          providerId:'muse', accountUuid:'row-'+i, messages:[{role:'assistant',id:'a'+i,status,content:'审核'}],
        })));
      });
      await top('通知');
      await page.getByText('任务记录未加载').waitFor();
      await page.locator('.lake-pop').getByRole('button',{name:/CEO007.*待审批/}).waitFor();
      await page.keyboard.press('Escape');
      await page.evaluate(() => { window.failTasks = false; });
      await top('任务队列');
      await page.getByRole('button',{ name:'1 待审批' }).click();
      await page.getByRole('tab',{name:/待审批/,selected:true}).waitFor();
      assert.equal(await page.locator('.mb-row').count(), 1);
      assert.match(await page.locator('.mb-row').innerText(), /CEO007/);
      await page.getByRole('tab',{name:/全部/}).click();
      await page.evaluate(() => window.setBoardChats([]));
      await page.getByRole('button',{name:'任务视图'}).click();
      await page.locator('.lake-task').first().click();
      await page.locator('.mb-composer textarea').fill('湖面草稿');
      await nav('会话中心'); await nav('任务工作台');
      assert.equal(await page.locator('.mb-composer textarea').inputValue(),'湖面草稿');
      await snap('lake-tasks');
      await page.locator('.mb-heading').getByRole('button',{name:'任务记录'}).click();
      await page.locator('.tc-center .mb-heading').getByRole('button',{name:'任务工作台'}).click();
      await top('任务队列');
      await page.locator('.lake-pop select').selectOption({label:'4'});
      await page.keyboard.press('Escape');
      await page.keyboard.press('Control+k');
      await page.locator('.lake-pop input').fill('not-in-the-index-5168');
      await page.waitForSelector('.lake-no-match');
      await page.locator('.lake-pop input').fill('账号管理');
      await page.keyboard.press('ArrowDown');
      assert.ok(await page.locator('.lake-results button:focus').count());
      await page.keyboard.press('Enter');
      await page.waitForSelector('.lake-pop',{state:'hidden'});
      await page.locator('.mb-row').first().click();
      await page.getByRole('button',{name:'打开 Muse 网页'}).click();
      await page.waitForSelector('.wx-stage-webview');
      const bounds = () => page.waitForFunction(()=>{
        const rect = document.querySelector('.wx-stage-webview')?.getBoundingClientRect();
        const bottom = document.querySelector('.wx-stage-header')?.getBoundingClientRect().bottom;
        return rect && Math.abs(window.bounds.width - rect.left - 1)<1 && Math.abs(window.bounds.topOffset-bottom)<1;
      });
      await bounds(); await snap('lake-web');
      await top('切换侧栏'); await bounds(); await top('切换侧栏'); await bounds();
      await top('后退'); await page.waitForSelector('.mb-panel');
      await top('前进'); await page.waitForSelector('.wx-stage-webview');
      for (let i=0; i<20; i++) {
        await nav('任务工作台'); await page.waitForSelector('.mb-row');
        await nav('会话中心'); await page.waitForSelector('#app:not([inert])');
      }
      await nav('任务工作台');
      await page.locator('.lake-shell nav button[title="CEO007 · 空闲"]').click();
      await page.waitForSelector('.wx-stage-webview'); // shortcuts preserve web mode
      await nav('任务工作台');
      await page.locator('.mb-detail-end > button').last().click();
      await page.locator('#cue-direct-input').fill('chat draft');
      await nav('任务工作台'); await nav('会话中心');
      assert.equal(await page.locator('#cue-direct-input').inputValue(),'chat draft');
      await snap('lake-chat');
      await nav('团队中心'); await page.waitForSelector('.mb-team'); await snap('lake-team');
      await nav('员工'); await page.waitForSelector('.emp-detail'); await snap('lake-employee');
      await page.evaluate(() => { window.failAssets = true; });
      await nav('素材库');
      const library = page.locator('.mb-assets');
      await library.getByRole('alert').waitFor();
      for (const name of ['收藏','全部']) {
        await library.getByRole('button',{ name, exact:true }).click();
        assert.match(await library.innerText(), /读取归档列表失败/);
        assert.doesNotMatch(await library.innerText(), /0 件素材|原件就会显示|当前没有匹配/);
      }
      await page.evaluate(() => { window.failAssets = false; });
      await library.getByText('重试').click();
      await page.waitForSelector('.lake-cover img'); await snap('lake-assets');
      await page.locator('.lake-cover').first().click();
      await page.waitForSelector('.lake-lightbox img');
      await page.keyboard.press('ArrowRight');
      await page.waitForSelector('.lake-lightbox img[alt="Lake 2.webp"]');
      await page.getByRole('button',{name:'放大',exact:true}).click();
      await page.waitForSelector('.lake-lightbox [data-zoomed=true]');
      await snap('lake-preview');
      const viewport = page.locator('.lake-lightbox .lake-viewport');
      for (let i = 0; i < 11; i++) await viewport.press('+');
      await page.getByRole('button',{name:'适应画布'}).filter({hasText:'400%'}).waitFor();
      const box = await viewport.boundingBox();
      for (let i = 0; i < 3; i++) {
        await page.mouse.move(box.x + 5, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width - 5, box.y + box.height / 2);
        await page.mouse.up();
      }
      for (const width of [640, 1360]) {
        await page.setViewportSize({width, height:860});
        await page.waitForFunction(() => {
          const el = document.querySelector('.lake-lightbox .lake-viewport');
          const img = el.querySelector('img');
          const fitted = Math.min(el.clientWidth, el.clientHeight * img.naturalWidth / img.naturalHeight);
          const dx = new DOMMatrix(getComputedStyle(el.firstElementChild).transform).m41;
          return Math.abs(dx - Math.max(0, (4 * fitted - el.clientWidth) / 2)) < 2;
        });
      }
      await page.getByRole('button',{name:'适应画布'}).click();
      assert.ok(await viewport.evaluate(el => new DOMMatrix(getComputedStyle(el.firstElementChild).transform).isIdentity));
      await page.keyboard.press('Escape');
      await page.waitForSelector('.lake-lightbox',{state:'detached'});
      const picks = page.locator('.mb-asset-info input');
      await picks.first().check(); await picks.nth(1).check();
      await page.locator('.lake-selection').getByRole('button',{name:'移入回收站'}).click();
      await page.getByRole('button',{name:/撤销移入回收站/}).click();
      await page.waitForFunction(()=>document.querySelectorAll('.lake-cover').length===4);
      assert.deepEqual(await page.evaluate(()=>window.restored),['0']);
      await picks.first().check();
      await page.getByRole('button',{name:'批量导出'}).click();
      await page.getByRole('button',{name:'用作参考'}).first().click();
      await page.waitForSelector('.lake-canvas .lake-viewport img');
      await page.locator('.lake-canvas .lake-viewport').dblclick();
      await page.waitForSelector('.lake-lightbox img');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.lake-lightbox',{state:'detached'});
      await page.locator('.st-prompt').fill('风吹过湖面，远处群山渐渐隐入晨雾。');
      await top('深色模式'); await snap('lake-studio');
      await page.getByRole('button',{name:'校对任务'}).click();
      await page.waitForSelector('.lake-check');
      await nav('素材库'); await nav('创作台');
      assert.match(await page.locator('.st-prompt').inputValue(),/湖面/);
      assert.deepEqual(await page.evaluate(()=>window.writes),['asset_export']);
      await page.getByRole('button',{name:'加入队列'}).click();
      await page.waitForFunction(()=>localStorage.getItem('muse-board.studio.queue.v1'));
      await nav('素材库');
      await page.waitForFunction(()=>window.writes.includes('studio_create'));
      await nav('创作台'); await page.waitForTimeout(2000);
      assert.deepEqual(await page.evaluate(()=>window.writes),['asset_export','studio_create']);
      await top('浅色模式');
      await nav('外部接入'); await page.waitForSelector('.aa-main .team-tabs'); await snap('lake-access');
      await page.locator('.aa-main').getByRole('button',{name:'技能',exact:true}).click(); await page.waitForSelector('.agent-skill');
      await nav('应用设置'); await page.waitForSelector('.settings-modal-card'); await snap('lake-settings');
      await page.evaluate(() => { window.confirms = 0; window.confirm = () => { window.confirms++; return true; }; });
      const zoomIn = async () => {
        await page.click('[data-settings-tab="appearance"]');
        await page.click('[data-ui-zoom-preset="125"]');
        await page.keyboard.press('Control+=');
        assert.equal(await page.locator('#modal-ui-zoom-pct').innerText(),'130%');
      };
      await zoomIn();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.zoomCalls.at(-1).zoomPercent === 100);
      assert.deepEqual(await page.evaluate(() => window.zoomCalls.slice(-3).map(c => c.persist)), [false,false,false]);
      assert.equal(await page.evaluate(() => window.confirms), 1);
      await page.reload();
      await nav('应用设置');
      await page.click('[data-settings-tab="appearance"]');
      assert.equal(await page.locator('#modal-ui-zoom-pct').innerText(),'100%');
      await zoomIn();
      await page.click('#modal-confirm-btn');
      await page.locator('.settings-modal-card').waitFor({state:'detached'});
      await page.reload();
      await page.evaluate(() => { window.confirms = 0; window.confirm = () => { window.confirms++; return true; }; });
      await nav('应用设置');
      await page.locator('[data-settings-tab="appearance"]').click();
      assert.equal(await page.locator('#modal-ui-zoom-pct').innerText(),'130%');
      await page.click('[data-ui-zoom-preset="125"]');
      await page.keyboard.press('Control+=');
      for (const [key,value] of [['motion','off'],['surface','solid'],['motion','simple'],['motion','full'],['surface','glass']]) {
        await page.locator('[data-lake-option="'+key+'"][value="'+value+'"]').click();
        assert.equal(await page.locator('html').getAttribute('data-lake-'+key),value);
      }
      for (const density of ['compact','comfortable']) {
        await page.locator('[data-appearance-density="'+density+'"]').click();
        assert.equal(await page.locator('html').getAttribute('data-density'),density);
      }
      await page.locator('[data-layout-lake="false"]').click();
      await page.waitForSelector('.lake-shell',{state:'detached'});
      await page.locator('[data-layout-lake="true"]').click();
      await page.waitForSelector('.lake-shell',{state:'attached'});
      await page.locator('#settings-close-x-btn').click();
      assert.equal(await page.evaluate(() => window.confirms), 0);
      await nav('任务工作台');
      for (const width of [1280,1125,1024,900,768,390,320]) {
        await page.setViewportSize({width,height:760});
        if (width===390 || width===1024) await snap('lake-'+width);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && document.querySelector('.lake-top').scrollWidth<=innerWidth+1),'overflow '+width);
      }
      await page.setViewportSize({width:1360,height:860});
      await top('任务队列');
      await page.getByRole('button', {name:'暂停派发'}).click();
      await page.getByRole('button', {name:'继续派发'}).waitFor();
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.setBoardChats([{providerId:'muse', accountUuid:'row-1',
        messages:[{role:'assistant',id:'approve',status:'waiting_approval',content:'审核'}]}]));
      await page.locator('.mb-row').filter({hasText:'CEO007'}).click();
      await page.locator('.mb-composer textarea').fill('排队任务');
      await page.getByRole('button',{name:'核对当前任务'}).click();
      await page.getByRole('button',{name:'确认派发'}).click();
      const markers = [];
      for (const name of ['CEO007 · 排队中','文章002 · 待审批']) {
        const shortcut = page.locator('.lake-shell nav').getByRole('button',{name,exact:true});
        assert.equal(await shortcut.getAttribute('title'),name);
        markers.push(await shortcut.locator('.lake-dot').evaluate(el => {
          const css = getComputedStyle(el);
          return [css.backgroundColor, css.borderRadius];
        }));
      }
      assert.notEqual(markers[0][0],markers[1][0]);
      assert.notEqual(markers[0][1],markers[1][1]);
    }
    if (!classic) assert.equal(await page.locator('.lake-shell').count(),1);
  }
  assert.deepEqual(errors, []);
} finally {await browser.close()}
