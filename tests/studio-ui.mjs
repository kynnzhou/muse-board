import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Bundle entirely in memory and intercept every request. Never contact the desktop backend.
const { outputFiles } = await build({
  stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import {createRoot} from 'react-dom/client';
    import './src/board/board.css';
    import {Studio} from './src/board/Studio';
    const assets = [], tasks = [];
    window.creates = [];
    window.retries = [];
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, {action,args}) => {
      if(cmd !== 'board_workspace') throw Error(cmd);
      if(action === 'asset_list') return structuredClone(assets);
      if(action === 'studio_reference') {
        if(!args.data.startsWith('iVBOR') || args.mimeType !== 'image/png') throw Error('reference');
        const image = {id:'ref',sizeBytes:64,name:args.name,mimeType:args.mimeType,archivedAtMs:1};
        assets.push(image);
        return image;
      }
      if(action === 'studio_create') {
        window.creates.push(args);
        const id = 't' + window.creates.length;
        const image = args.kind === 'image';
        assets.push({sizeBytes:128,id:'file'+id,taskId:id,name:id+(image?'.png':'.mp4'),mimeType:image?'image/png':'video/mp4',accountUuid:'a',archivedAtMs:1});
        const task = {...args,id,accountId:'a',status:'done',assetIds:['file'+id]};
        if (args.prompt === '下载失败') Object.assign(task, {studioProtocol:true, status:'needs_review', downloadPending:[0], assetIds:[]});
        tasks.push(task);
        return task;
      }
      if(action === 'studio_redownload') {
        window.retries.push(args);
        const task = tasks.find(t => t.id === args.id);
        return Object.assign(task,{status:'done',downloadPending:[],assetIds:['file'+task.id]});
      }
      if(action === 'asset_preview') return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      if(action === 'task_get') return tasks.find(t=>t.id===args.id);
      throw Error(action);
    }};
    createRoot(document.querySelector('#root')).render(<Studio accounts={[{uuid:'a',alias:'模拟甲'}]}/>);
  ` },
  loader: { ".webp": "dataurl" }, jsx: "automatic", bundle: true, write: false, outdir: "out",
});
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH, headless: true,
});
try {
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html",
    body: '<!doctype html><meta charset="utf-8"><div class="mb-panel" id="root" style="grid-template-columns:0 1fr 0;grid-template-rows:1fr"></div>' }));
  async function load() {
    await page.goto("https://example.invalid/");
    await page.addStyleTag({ content: outputFiles.find(x => x.path.endsWith(".css")).text });
    await page.addScriptTag({ content: outputFiles.find(x => x.path.endsWith(".js")).text });
  }
  await load();
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  const requests = () => page.evaluate(() => window.creates);
  await click("批量");
  await page.getByLabel("批量提示词").fill("prompt,kind,repeat\n模拟一,image,7\n模拟二,video,1");
  await click("解析文本");
  assert.ok(await button("加入队列").isDisabled());
  await page.getByLabel("第 2 行次数").fill("1");
  await click("保存草稿");
  await load();
  await click("批量");
  await click("载入草稿");
  assert.equal(await page.getByLabel("第 3 行提示词").inputValue(), "模拟二");
  for (const width of [1280, 620, 340]) {
    await page.setViewportSize({ width, height: 700 });
    assert.ok(await page.locator(".st-scroll").evaluate(e => e.scrollWidth <= e.clientWidth), "overflow at " + width);
  }
  await page.setViewportSize({width: 900, height: 760});
  await click("创作");
  const base64 = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  await page.locator('input[type=file][multiple]').setInputFiles({ name: "demo.png", mimeType: "image/png", buffer: Buffer.from(base64, "base64") });
  await button("移除参考图").waitFor();
  await page.getByAltText("参考图预览").waitFor();
  await page.getByLabel("提示词", {exact:true}).fill("测试图片");
  await click("加入队列");
  await click("选稿");
  assert.deepEqual((await requests())[0].referenceIds, ["ref"]);
  assert.ok(await button("确认选稿并继续制作").isDisabled());
  await page.getByLabel("下一步指令").fill("测试视频");
  assert.equal((await requests()).length, 1);
  await click("确认选稿并继续制作");
  await click("续接视频");
  assert.deepEqual((await requests())[1].referenceIds, ["filet1"]);
  await page.getByLabel("步数（1–6）").fill("2");
  await click("确认续接");
  await button("已归档 2").waitFor();
  assert.deepEqual((await requests()).slice(2).map(x => [x.extendId, x.accountId]), [["t2", "a"], ["t3", "a"]]);
  const download = page.waitForEvent("download");
  await click("导出 CSV");
  const csv = await download;
  assert.match(csv.suggestedFilename(), /^studio-.*\.csv$/);
  const stream = await csv.createReadStream();
  const chunks = [];
  for await (const data of stream) chunks.push(data);
  const body = Buffer.concat(chunks).toString("utf8");
  assert.match(body, /"filet3","t2"/);
  assert.match(body, /"filet4","t3"/);
  await click("批量");
  await page.locator('input[accept=".csv,.txt"]').setInputFiles({
    name: "mock.txt", mimeType: "text/plain", buffer: Buffer.from("# ignore\n测试行 A\n测试行 B\n测试行 C"),
  });
  await page.getByLabel("第 4 行提示词").waitFor();
  await click("加入队列");
  await click("暂停排队");
  await button("继续排队").waitFor();
  await load();
  await click("队列");
  await button("继续排队").waitFor();
  assert.equal((await requests()).length, 0);
  await click("继续排队");
  await page.waitForFunction(() => window.creates.length > 0);
  await click("取消剩余");
  await page.getByRole("button", { name: /已取消/ }).waitFor();
  await click("创作");
  await page.getByLabel("提示词", {exact:true}).fill("下载失败");
  await click("加入队列");
  await button("仅重新下载").waitFor();
  const sends = (await requests()).length;
  assert.equal(await button("重试此项").count(), 0);
  await click("仅重新下载");
  await button("已归档 1").waitFor();
  assert.deepEqual(await page.evaluate(() => window.retries), [{id: "t" + sends}]);
  assert.equal((await requests()).length, sends);
  await click("预览");
  await page.locator("img.st-preview").waitFor();
  await click("收起预览");
  await page.locator("img.st-preview").waitFor({ state: "detached" });
  await page.evaluate(() => sessionStorage.setItem("muse-board.studio.references.v1", JSON.stringify(["ref"])));
  await load();
  await button("移除参考图").waitFor();
  assert.equal((await requests()).length, 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("muse-board.studio.references.v1")), null);
  await page.evaluate(() => localStorage.setItem("muse-board.studio.draft.v1", JSON.stringify({
    pool: [], project: "", prompt: "draft", kind: "image", repeat: "1", refs: ["1", "2", "3", "4", "5", "6"], rows: [], raw: "",
  })));
  await click("载入草稿");
  // Reloading the fixture empties its archive. Upload one image from the batch tab for reuse.
  await click("批量");
  await page.locator('input[type=file][multiple]').setInputFiles({ name: "extra.png", mimeType: "image/png", buffer: Buffer.from(base64, "base64") });
  await button("上传参考图").waitFor();
  await click("素材与产物");
  assert.ok(await button("用作参考").isDisabled());
  await click("创作");
  await button("移除参考图").first().click();
  await click("素材与产物");
  await click("用作参考");
  assert.equal(await button("移除参考图").count(), 6);
  assert.deepEqual(errors, []);
  console.log("Studio UI passed: draft, row repair, responsive layout, reference, explicit selection, two-step extension, CSV, restart, resume, cancel, download-only, preview, library handoff");
} finally { await browser.close(); }
