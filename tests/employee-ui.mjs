import { build } from "esbuild";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

// Bundle in memory and intercept every request. No desktop bridge or persistent browser profile.
const { outputFiles } = await build({
  stdin: {
    contents: `
import {createRoot} from 'react-dom/client';
import './src/board/board.css';
import {Employees} from './src/board/Employees';
import {libraryStore,append,empty} from './src/board/library';
const accounts=[{uuid:'a',alias:'甲'},{uuid:'b',alias:'乙'},{uuid:'c',alias:'丙'}];
const row={id:'demo',name:'测试员工',handle:'example',avatar:2,accountId:'a',revision:7,updatedAt:100,files:{'IDENTITY.md':'原文'},description:'仅用于测试',autoSwap:false};
const taken={...row,id:'other',name:'其他员工',accountId:'c',handle:'other'};
const backup={...row,accountId:'b',revision:4,files:{'SOUL.md':'旧风格','IDENTITY.md':'旧身份'}};
window.calls=[];
window.__TAURI_INTERNALS__={invoke:async(cmd,{action,args})=>{
 if(cmd!=='board_workspace')throw Error(cmd);
 window.calls.push({action,args});
 switch(action){
 case 'employee_list':return structuredClone([row,taken]);
 case 'employee_snapshots':return [{snapshotId:'s4',createdAt:99,employee:backup}];
 case 'employee_export':return {data:'UEs='};
 case 'employee_create':case 'employee_import':return {...row,id:'new',accountId:null,...args};
 case 'employee_delete':return true;
 case 'employee_restore':return {...backup,revision:row.revision+1};
 case 'employee_swap':case 'employee_update':
 if(args.revision!==row.revision)throw Error('员工档案版本冲突，请刷新后重试');
 Object.assign(row,args,{revision:row.revision+1});return structuredClone(row);
 default:throw Error(action);
 }
}};
window.externalEdit=()=>{row.revision++;row.files['IDENTITY.md']='外部编辑';row.files['USER.md']='新的偏好'};
window.readTeam=libraryStore;
libraryStore('a',{from:0,next:append(empty(),'skill','测试技能','正文','test')}).then(()=>{
createRoot(document.getElementById('root')).render(<Employees accounts={accounts} dispatch={async (id,prompt)=>{window.task={id,prompt}}}/>);
});`,
    loader: "tsx",
    resolveDir: process.cwd(),
  },
  jsx: "automatic",
  bundle: true,
  write: false,
  outdir: "out",
  loader: { ".webp": "dataurl" },
});
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge",
  executablePath: process.env.CHROME_PATH,
  headless: true,
});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><div class="mb-panel" id="root"></div>',
    }),
  );
  await page.goto("https://example.invalid/");
  await page.addStyleTag({
    content: outputFiles.find((f) => f.path.endsWith(".css")).text,
  });
  await page.addScriptTag({
    content: outputFiles.find((f) => f.path.endsWith(".js")).text,
  });
  const button = (name) =>
    page.getByRole("button", { name, exact: typeof name === "string" });
  const click = async (name) => button(name).click();
  const last = () => page.evaluate(() => window.calls.at(-1));
  await button("编辑员工").waitFor();
  for (const width of [1280, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    assert.deepEqual(
      await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            ".emp-center,.emp-detail,.emp-files,.emp-center .mb-heading",
          ),
        ]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.className),
      ),
      [],
      String(width),
    );
  }
  await page.setViewportSize({ width: 1100, height: 800 });
  await click("派发任务");
  await page.locator("textarea").fill(" 模拟任务 ");
  await click("确认派发");
  assert.deepEqual(await page.evaluate(() => window.task), {
    id: "demo",
    prompt: "模拟任务",
  });
  await click(/身份.*IDENTITY/);
  await page.locator("textarea").fill("我的草稿");
  await page.evaluate(() => window.externalEdit());
  await click("保存并备份");
  await page.getByRole("alert").waitFor();
  await click("核对最新版");
  await page.getByText("外部编辑").waitFor();
  assert.equal(await page.locator("textarea").inputValue(), "我的草稿");
  await click("确认保存到 v8");
  assert.deepEqual((await last()).args.files, {
    "IDENTITY.md": "我的草稿",
    "USER.md": "新的偏好",
  });
  await click("团队资料");
  await click("只选新增");
  await click("导入员工档案 (1)");
  assert.equal(
    (await last()).args.files["workspace/custom-skills/测试技能/SKILL.md"],
    "正文",
  );
  await click("团队资料");
  await page.getByLabel("团队账号").selectOption("b");
  await page.getByLabel("传输方向").selectOption("out");
  await page
    .getByLabel("选择 workspace/custom-skills/测试技能/SKILL.md")
    .check();
  await click("导出到团队 (1)");
  await page.getByText("已保存到团队资料").waitFor();
  assert.equal(
    await page.evaluate(async () => (await window.readTeam("b")).items[0].name),
    "测试技能",
  );
  await click("换绑 / 解绑");
  const target = page.getByLabel("目标账号");
  assert.ok(await target.locator('option[value="c"]').isDisabled());
  await target.selectOption("b");
  await page.getByText("补入 · SOUL.md", { exact: true }).waitFor();
  await page.getByLabel("档案处理").selectOption("clean");
  await page.getByText("不补入 · SOUL.md").waitFor();
  await click("确认换绑");
  assert.deepEqual((await last()).args, {
    id: "demo",
    revision: 10,
    mode: "clean",
    accountId: "b",
  });
  await click("换绑 / 解绑");
  await target.selectOption("");
  await click("确认解绑");
  assert.equal((await last()).args.accountId, null);
  assert.ok(await button("派发任务").isDisabled());
  await click("快照");
  await click("确认恢复 v4");
  assert.equal((await last()).args.snapshotId, "s4");
  await click("导出 ZIP");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    click("下载 ZIP"),
  ]);
  assert.equal(download.suggestedFilename(), "example.zip");
  assert.deepEqual(await last(), { action: "employee_export", args: { id: "demo", revision: 13 } });
  await click("导入 ZIP");
  await page
    .locator("input[type=file]")
    .setInputFiles({
      name: "demo.zip",
      mimeType: "application/zip",
      buffer: Buffer.from("PK"),
    });
  await click("确认导入");
  // Reading the file is asynchronous, so the click can finish before the import starts.
  await page.waitForFunction(() => window.calls.at(-1)?.action === "employee_import");
  assert.deepEqual(await last(), {
    action: "employee_import",
    args: { data: "UEs=" },
  });
  await click("删除员工");
  assert.ok(await button("确认删除").isDisabled());
  await page.getByLabel(/确认删除员工/).fill("测试员工");
  await click("确认删除");
  assert.equal((await last()).args.confirmName, "测试员工");
  await click("新建员工");
  await page.getByLabel("姓名", { exact: true }).fill("新员工");
  await page.getByLabel("员工标识").fill("new-employee");
  await click("创建员工");
  assert.equal((await last()).args.handle, "new-employee");
  assert.deepEqual(errors, []);
  console.log("Employee UI checks passed");
} finally {
  await browser.close();
}
