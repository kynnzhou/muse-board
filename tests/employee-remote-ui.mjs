import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// In-memory bundle, isolated browser contexts, no account or network access.
const { outputFiles } = await build({
  stdin: {
    contents: `
import { createRoot } from 'react-dom/client';
import './src/board/board.css';
import { Employees } from './src/board/Employees';
const accounts = ['a','b','c','d'].map(uuid => ({uuid, alias: 'Muse ' + uuid}));
const row = { id:'demo', name:'Demo', handle:'demo', avatar:0, accountId:'a', revision:4, updatedAt:100,
  files:{'IDENTITY.md':'original'}, binaryFiles:{'workspace/custom-skills/demo/logo.png':'/wAA'},
  description:'', autoSwap:true };
window.calls = [];
window.transfer = {pending:false, canUndo:false};
window.__TAURI_INTERNALS__ = {invoke:async (cmd, {action,args}) => {
  if (cmd !== 'board_workspace') throw Error(cmd);
  window.calls.push({action,args});
  if (action === 'employee_list') return structuredClone([row, {...row,id:'other',accountId:'c'}]);
  if (args.id !== row.id || args.revision !== row.revision) throw Error('stale revision');
  switch (action) {
    case 'employee_remote_status': return structuredClone(window.transfer);
    case 'employee_update': Object.assign(row, args); break;
    case 'employee_remote_preview':
      if (window.delay) await new Promise(resolve => { window.release = resolve });
      return {token:'preview-' + window.calls.length, changes: args.operation === 'pull' ? [] : [
        {kind:'add',path:'SOUL.md'}, {kind:'update',path:'IDENTITY.md'},
        ...(args.mode === 'clean' ? [{kind:'delete',path:'memory/old.md'}] : [])]};
    case 'employee_remote_apply':
      if (window.interrupt) {
        window.transfer = {pending:true, canUndo:true, accountId:args.accountId, error:'写入 memory/old.md 失败: offline'};
        throw Error(window.transfer.error);
      }
      row.accountId = args.accountId;
      break;
    case 'employee_remote_retry': row.accountId = window.transfer.accountId; break;
    case 'employee_remote_undo': row.accountId = 'a'; break;
    default: throw Error(action);
  }
  window.transfer = {pending:false, canUndo:action === 'employee_remote_retry', accountId:row.accountId};
  row.revision++;
  return structuredClone(row);
}};
createRoot(document.getElementById('root')).render(<Employees accounts={accounts} dispatch={async()=>{}}/>);
`,
    loader: "tsx",
    resolveDir: process.cwd(),
  },
  bundle: true, jsx: "automatic", write: false, outdir: "out", loader: { ".webp": "dataurl" },
});
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge",
  executablePath: process.env.CHROME_PATH,
  headless: true,
});
try {
  for (const locale of ["zh-CN", "en"]) {
    const page = await browser.newPage({ locale });
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.setDefaultTimeout(6500);
    await page.route("**/*", route => route.abort());
    await page.setContent('<!doctype html><div class="mb-panel" id="root"></div>');
    for (const f of outputFiles) {
      if (f.path.endsWith(".css")) await page.addStyleTag({ content: f.text });
      if (f.path.endsWith(".js")) await page.addScriptTag({ content: f.text });
    }
    const text = (zh, en) => locale === "en" ? en : zh;
    const button = (zh, en) => page.getByRole("button", {name:text(zh, en), exact:true});
    const click = (zh, en) => button(zh,en).click();
    const last = () => page.evaluate(() => window.calls.at(-1));
    const open = () => click("远程档案", "Remote profile");
    const operation = page.getByLabel(text("远程操作", "Remote operation"));
    const mode = page.getByLabel(text("写入方式", "Write mode"));
    const target = page.getByLabel(text("目标账号", "Target account"));
    const preview = () => click("预览差异", "Preview changes");
    const apply = button("确认写入并换绑", "Confirm write and switch");
    const retry = button("重试未完成的写入", "Retry unfinished write");
    const undo = page.getByText(text("撤销远程写入", "Undo remote write"), {exact:true});
    const fit = async () => assert.ok(await page.getByRole("dialog").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.getByText(text("本机档案 · 2", "Local files · 2")).waitFor();
    assert.ok(await page.getByRole("button", { name:/logo.png/ }).isDisabled());
    assert.ok(!(await page.locator("body").innerText()).includes("/wAA"));
    await click("编辑员工", "Edit employee");
    const auto = page.getByLabel(text("允许自动换绑", "Allow automatic switching"));
    assert.equal(await auto.isChecked(), false);
    await auto.check();
    assert.ok(await button("保存资料", "Save profile").isDisabled());
    assert.equal(await page.locator(".emp-targets input").count(), 2);
    await page.getByLabel("Muse b · b").check();
    await page.getByLabel(text("定期从绑定账号", "Periodically sync")).check();
    await page.getByLabel(text("默认手动换绑模式", "Default manual switch mode")).selectOption("clean");
    await page.setViewportSize({width: 320, height: 760});
    await fit();
    await click("保存资料", "Save profile");
    assert.deepEqual((await last()).args, { id:"demo", revision:4, name:"Demo", handle:"demo", avatar:0,
      description:"", autoSwap:true, autoTargets:["b"], swapMode:"clean", syncEnabled:true });
    await open();
    await preview();
    await page.getByText(text("文件无变化", "No file changes")).waitFor();
    assert.deepEqual(await last(), {action:"employee_remote_preview", args:{id:"demo",revision:5,accountId:"a",mode:"merge",operation:"pull"}});
    await click("确认拉取", "Confirm pull");
    assert.equal((await last()).action, "employee_remote_apply");
    await open();
    await operation.selectOption("push");
    assert.equal(await mode.inputValue(), "clean");
    await mode.selectOption("merge");
    await preview();
    await button("确认写回", "Confirm push").waitFor();
    assert.deepEqual((await last()).args, {id:"demo",revision:6,accountId:"a",mode:"merge",operation:"push"});
    await operation.selectOption("swap");
    assert.equal(await button("确认写回", "Confirm push").count(), 0);
    assert.equal(await target.locator("option:disabled").count(), 2);
    await target.selectOption("b");
    await page.evaluate(() => { window.delay = true; });
    await preview();
    await page.waitForFunction(() => !!window.release);
    await target.selectOption("d");
    await page.evaluate(() => { window.delay = false; window.release(); });
    await button("预览差异", "Preview changes").waitFor();
    assert.equal(await apply.count(), 0);
    await preview();
    await apply.waitFor();
    await mode.selectOption("clean");
    assert.equal(await apply.count(), 0);
    await preview();
    await page.getByText("memory/old.md", {exact:false}).waitFor();
    await fit();
    const token = await page.evaluate(() => "preview-" + window.calls.length);
    await page.evaluate(() => { window.interrupt = true; });
    await apply.click();
    await retry.waitFor();
    await undo.waitFor();
    assert.equal(await page.getByRole("alert").count(), 1);
    assert.equal(await page.getByRole("alert").innerText(), text("写入 memory/old.md 失败: offline", "Failed to write memory/old.md. offline"));
    assert.equal(await operation.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.calls.at(-2)), {action:"employee_remote_apply",
      args:{id:"demo",revision:6,accountId:"d",mode:"clean",operation:"swap",token}});
    await fit();
    if (locale === "en") {
      await retry.click();
      assert.deepEqual(await last(), {action:"employee_remote_retry", args:{id:"demo",revision:6}});
      await open();
      await undo.waitFor();
      assert.equal(await retry.count(), 0);
    }
    await undo.click();
    assert.equal((await last()).action, "employee_remote_status");
    await click("确认撤销远程写入", "Confirm remote undo");
    assert.deepEqual(await last(), {action:"employee_remote_undo", args:{id:"demo",revision:locale === "en" ? 7 : 6}});
    await click("编辑员工", "Edit employee");
    await auto.uncheck();
    await click("保存资料", "Save profile");
    assert.deepEqual((await last()).args.autoTargets, []);
    assert.equal((await last()).args.autoSwap, false);
    await page.evaluate(() => {
      window.transfer = {pending:true, canUndo:false, accountId:"b", automatic:true, reason:"quota"};
    });
    await open();
    await retry.waitFor();
    assert.equal(await undo.count(), 0);
    await page.getByText(text("自动换绑 · 额度用尽", "Automatic switch · Quota exhausted")).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
    console.log("Employee remote UI passed", locale);
  }
} finally {
  await browser.close();
}
