import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Keep the component, the bridge and the whole task store in memory.
const { outputFiles } = await build({
  stdin: {
    contents: `import {createRoot} from "react-dom/client";
      import "./src/board/board.css";
      import {TaskCenter} from "./src/board/TaskCenter";
      createRoot(document.querySelector(".mb-panel")).render(<TaskCenter />);`,
    loader: "tsx", resolveDir: process.cwd(),
  },
  jsx: "automatic", bundle: true, write: false, outdir: "out",
  loader: { ".webp": "dataurl" },
});

function mockBridge() {
  const sample = {
    id: "one", code: "T-01", prompt: "设计封面", employeeName: "陈编辑", employeeId: "emp1",
    kind: "employee", status: "done", accountId: "a1", topicId: "topic1", createdAt: 1700000000000,
    project: "冬季", batchId: "batch-1", choices: ["浅色", "深色"],
    result: { content: "请选择版本", media: [{ kind: "image", name: "封面.png", local_path: "/mock/封面.png" }] },
  };
  window.tasks = [
    { ...sample, id: "two", code: "T-02", prompt: "撰写文案", status: "needs_review", createdAt: 2, result: { error: "连接中断" } },
    { ...sample, id: "three", code: "T-03", prompt: "生成视频", status: "running", createdAt: 3, result: {} },
    { id: "four", code: "G-04", kind: "group", status: "waiting_approval", groupId: "g1", createdAt: 4,
      prompt: "集体评议", result: { replies: [
        { sender_name: "美术", status: "done", media: [{ kind: "image", name: "海报.png", local_path: "/mock/海报.png" }] },
        { sender_name: "策划", status: "error", error: "连接中断" },
        { sender_name: "导演", status: "done", content: "画面合格" },
      ] } },
    sample,
  ];
  window.calls = [];
  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, { action, args }) => {
      if (cmd !== "board_workspace") throw Error(cmd);
      window.calls.push({ action, args });
      if (window.fail === action) {
        window.fail = "";
        throw Error("模拟接口失败");
      }
      if (action === "task_list") return structuredClone(window.tasks);
      const task = window.tasks.find(t => t.id === args.id);
      switch (action) {
        case "task_isolated_approve": task.status = "running"; return true;
        case "task_cancel": task.status = "cancelled"; return true;
        case "task_resolve": task.status = args.status; return true;
        case "task_remove": window.tasks = window.tasks.filter(t => t !== task); return true;
        case "task_rerun":
        case "task_reply": {
          const n = window.tasks.length + 1;
          const child = { id: "child" + n, code: "C-" + n, parentId: task.id, status: "submitted",
            prompt: args.message || task.prompt, kind: task.kind, createdAt: sample.createdAt + n };
          window.tasks.push(child);
          return structuredClone(child);
        }
        default: throw Error(action);
      }
    },
  };
}

test("TaskCenter with a simulated workspace", async t => {
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "msedge",
    executablePath: process.env.CHROME_PATH, headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.fulfill({
    contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><div class="mb-panel"></div>',
  }));
  await page.goto("https://board.invalid/");
  await page.evaluate(mockBridge);
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  const list = page.getByRole("navigation", { name: "任务列表" });
  const detail = page.getByRole("article", { name: "任务详情" });
  const writes = () => page.evaluate(() => window.calls.filter(c => c.action !== "task_list"));
  const pick = code => list.getByRole("button").filter({ hasText: code }).click();
  const query = page.getByLabel("搜索任务");
  await detail.waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls[0]), { action: "task_list", args: {} });
  assert.match(await detail.innerText(), /请选择版本[\s\S]*封面.png[\s\S]*mock/);
  for (const width of [1280, 810, 390, 320]) {
    await page.setViewportSize({ width, height: 760 });
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(".tc-center,.tc-split,.tc-list,.tc-detail,footer")]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), [], String(width));
  }
  await page.setViewportSize({ width: 1100, height: 780 });
  await page.getByLabel("追问内容").fill("草稿 A");
  await pick("T-02");
  await page.getByLabel("补录任务结果").fill("草稿 B");
  await pick("T-01");
  assert.equal(await page.getByLabel("追问内容").inputValue(), "草稿 A");
  await query.fill("g-04");
  assert.equal(await list.getByRole("button").count(), 1);
  assert.match(await detail.innerText(), /美术.*已完成.*海报.png.*mock.*策划.*失败.*连接中断.*导演.*已完成.*画面合格/s);
  assert.equal(await button("发送追问").count(), 0);
  await page.getByLabel("任务类型").selectOption("employee");
  await click("清除筛选");
  await page.getByLabel("任务状态").selectOption("needs_review");
  assert.match(await detail.innerText(), /连接中断/);
  assert.equal(await button("重跑").count(), 0);
  assert.equal(await button("发送追问").count(), 0);
  assert.equal(await button("移除记录").count(), 0);
  assert.deepEqual(await writes(), []);
  assert.equal(await page.getByLabel("补录任务结果").inputValue(), "草稿 B");
  await page.evaluate(() => { window.fail = "task_resolve"; });
  await click("补录并完成");
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByLabel("补录任务结果").inputValue(), "草稿 B");
  await page.getByLabel("补录任务结果").fill("");
  await page.evaluate(() => { window.fail = "task_resolve"; });
  await click("标记为失败");
  await page.getByRole("alert").waitFor();
  assert.equal(await button("重跑").count(), 0);
  await click("标记为失败");
  await click("清除筛选");
  assert.deepEqual((await writes()).at(-1), { action: "task_resolve", args: { id: "two", status: "failed" } });
  await pick("T-02");
  await click("重跑");
  await detail.getByText(/C-5/).waitFor();
  const rerun = (await writes()).at(-1);
  assert.equal(rerun.action, "task_rerun");
  assert.equal(rerun.args.id, "two");
  assert.ok(rerun.args.requestId);
  await click("取消任务");
  await button("移除记录").waitFor();
  assert.deepEqual((await writes()).at(-1), { action: "task_cancel", args: { id: "child5" } });
  await click("移除记录");
  await click("保留记录");
  await click("移除记录");
  await click("确认移除");
  await list.getByText(/C-5/).waitFor({ state: "hidden" });
  assert.deepEqual((await writes()).at(-1), { action: "task_remove", args: { id: "child5" } });
  await query.fill("T-01");
  assert.equal(await detail.count(), 0);
  await pick("T-01");
  await click("2. 深色");
  assert.equal(await page.getByLabel("追问内容").inputValue(), "深色");
  await page.evaluate(() => { window.fail = "task_reply"; });
  await click("发送追问");
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByLabel("追问内容").inputValue(), "深色");
  await click("发送追问");
  await detail.getByText(/C-5/).waitFor();
  const replies = (await writes()).filter(c => c.action === "task_reply");
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0], replies[1]);
  assert.ok(replies[0].args.requestId && replies[0].args.requestId !== rerun.args.requestId);
  assert.equal(replies[0].args.id, "one");
  assert.equal(replies[0].args.message, "深色");
  await detail.getByRole("button", { name: /T-01/ }).click();
  assert.equal(await page.getByLabel("追问内容").inputValue(), "");
  await detail.getByRole("button", { name: /C-5/ }).click();
  await page.evaluate(() => { window.fail = "task_list"; });
  await click("刷新");
  await page.getByRole("alert").filter({ hasText: "读取任务失败" }).waitFor();
  assert.equal(await button("取消任务").isDisabled(), true);
  await click("刷新");
  await page.getByRole("alert").waitFor({ state: "hidden" });
  await page.evaluate(() => { window.tasks.at(-1).status = "needs_review"; });
  await click("刷新");
  await button("标记为已完成").waitFor();
  await pick("T-01");
  assert.equal(await button("重跑").count(), 0);
  assert.equal(await button("发送追问").count(), 0);
  await click("查看待核对任务");
  await click("标记为已完成");
  await button("重跑").waitFor();
  assert.deepEqual((await writes()).at(-1), { action: "task_resolve", args: { id: "child5", status: "done" } });
  await page.getByLabel("追问内容").fill("    ");
  assert.equal(await button("发送追问").isDisabled(), true);
  await page.getByLabel("追问内容").fill("  继续细化  ");
  await click("发送追问");
  await detail.getByText(/C-6/).waitFor();
  const followUp = (await writes()).at(-1);
  assert.equal(followUp.args.message, "继续细化");
  assert.equal(followUp.args.id, "child5");
  assert.notEqual(followUp.args.requestId, replies[0].args.requestId);
  await page.evaluate(() => { window.tasks = []; });
  await click("刷新");
  await page.getByText("暂无任务记录").waitFor();
  assert.deepEqual(errors, []);
});

test("polling cannot retarget a filtered isolated approval", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    channel: process.env.CHROME_PATH ? undefined : "msedge" });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  await page.setContent('<div class="mb-panel"></div>');
  await page.evaluate(mockBridge);
  await page.evaluate(() => {
    window.tasks = ["A", "B"].map((id, i) => ({ id, prompt: `审批${id}`, code: id,
      kind: "isolated", isolated: true, createdAt: 100 - i, status: "waiting_approval",
      approval: { approvalId: id, summary: id, options: [{ decision: "once", label: "允许一次" }] },
    }));
  });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  await page.locator(".tc-detail").waitFor();
  await page.getByLabel("任务状态").selectOption("waiting_approval");
  await page.locator(".tc-detail").getByText("审批A").first().waitFor();
  await page.evaluate(() => {
    window.tasks.find(t => t.id === "A").status = "done";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.getByText(/任务状态已变化/).waitFor();
  assert.match(await page.getByRole("status").innerText(), /审批A/);
  assert.equal(await page.locator('.tc-list [aria-current=true],.tc-options button').count(), 0);
  await page.getByLabel("搜索任务").fill("no-match");
  await page.getByRole("button", { name: "清除筛选" }).click();
  assert.equal(await page.locator('.tc-list [aria-current=true],.tc-options button').count(), 0);
  await page.locator(".tc-list").getByText("审批B").click();
  await page.getByText("允许一次").click();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.action === "task_isolated_approve").map(c => c.args)),
    [{ id: "B", approvalId: "B", decision: "once" }]);
});

test("large task lists keep selection and search across pages", async t => {
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "msedge",
    executablePath: process.env.CHROME_PATH, headless: true,
  });
  t.after(() => browser.close());
  for (const size of [1000, 10000]) {
    const page = await browser.newPage({ locale: "zh-CN" });
    await page.setContent('<div class="mb-panel"></div>');
    await page.evaluate(mockBridge);
    await page.evaluate(n => {
      const sample = window.tasks.at(-1);
      window.tasks = Array.from({ length: n }, (_, i) => ({
        ...sample, id: String(i), code: "ID-" + i, prompt: "设计 cover " + i, createdAt: sample.createdAt - i,
      }));
    }, size);
    await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
    const start = performance.now();
    await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
    const rows = page.locator(".tc-list > button");
    await rows.first().waitFor();
    console.log({ size, rows: await rows.count(), initialMs: Math.round(performance.now() - start) });
    const query = page.locator(".tc-filters input[type=search]");
    await query.fill("ID-" + (size - 1));
    await page.locator(".tc-detail").getByText("设计 cover " + (size - 1), { exact: true }).first().waitFor();
    assert.equal(await rows.count(), 1);
    await query.fill("");
    await rows.nth(1).waitFor();
    assert.ok(await rows.count() <= 100);
    const pager = page.locator(".tc-pages select");
    await pager.selectOption({ index: (await pager.locator("option").count()) - 1 });
    await rows.last().click();
    assert.match(await rows.last().innerText(), new RegExp("ID-" + (size - 1)));
    assert.equal(await rows.last().getAttribute("aria-current"), "true");
    await query.fill("cover 0");
    assert.equal(await rows.count(), 1);
    await query.fill("");
    assert.equal(await rows.last().getAttribute("aria-current"), "true");
    if (process.env.TASK_BENCH) {
      for (let run = 1; run <= 3; run++) {
        const times = await query.evaluate(async input => {
          const samples = [];
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          for (let i = 0; i < 100; i++) {
            const start = performance.now();
            set.call(input, ["设计", "cover 1", "cover 2", ""][i % 4]);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            await new Promise(requestAnimationFrame);
            document.querySelector(".tc-list").getBoundingClientRect();
            samples.push(performance.now() - start);
          }
          return samples.sort((a, b) => a - b);
        });
        console.log({ size, run, median: times[49], p95: times[94] });
      }
    }
    await page.close();
  }
});

test("a press started on one approval cannot release on its replacement", async t => {
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "msedge",
    executablePath: process.env.CHROME_PATH, headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(5000);
  await page.setContent('<div class="mb-panel"></div>');
  await page.evaluate(mockBridge);
  await page.evaluate(() => {
    window.tasks = [{ id: "A", prompt: "审批任务", code: "A", kind: "isolated", isolated: true,
      createdAt: 100, status: "waiting_approval", approval: { approvalId: "first", summary: "操作甲",
        options: [{ decision: "once", label: "允许一次" }] } }];
  });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const button = page.getByText("允许一次");
  await button.hover();
  await page.mouse.down();
  await page.evaluate(() => {
    Object.assign(window.tasks[0].approval, { approvalId: "second", summary: "操作乙" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.getByText(/任务状态已变化/).waitFor();
  await page.mouse.up();
  const writes = () => page.evaluate(() => window.calls.filter(c => c.action !== "task_list"));
  assert.deepEqual(await writes(), []);
  assert.equal(await button.count(), 0);
  await page.locator(".tc-list button").click();
  await page.getByText("操作乙").waitFor();
  await button.click();
  assert.deepEqual(await writes(), [{ action: "task_isolated_approve", args: { id: "A", approvalId: "second", decision: "once" } }]);
});
