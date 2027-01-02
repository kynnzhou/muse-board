// All HTML and requests are local fixtures. No real accounts or approvals.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const source = readFileSync(process.env.MUSE_APPROVAL_SCRIPT ||
  "src-tauri/src/session_manager/muse_web_approval.js", "utf8").replace("__MUSE_DEFAULT_KEYWORDS__", readFileSync("src/muse-approval-keywords.json", "utf8"));
assert.equal(source.split("function scan() {").length, 2);
const measured = source.replace("function scan() {", "function scan() {\n" +
  "const started = performance.now();\n" +
  "try { return measuredScan(); } finally { window.scanTimes.push(performance.now() - started); }\n" +
  "}\nfunction measuredScan() {");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const tabs = '<nav><button aria-pressed="false" aria-label="动态">动态</button>' +
  '<button aria-pressed="true" aria-label="批准">批准</button>' +
  '<button aria-pressed="false" aria-label="身份">身份</button></nav>';
const panel = '<aside><header>示例 空闲中</header>' + tabs +
  '<div id="content"><h3>需要审核</h3><div id="requests"></div><h3>批准记录</h3></div></aside>';
const card = id => '<section data-request-id="' + id + '">允许助手访问网页来完成这项任务？' +
  '<button>允许一次</button><button>拒绝</button></section>';
const policy = { simple: true, browser: true, web: true, receive: true };
async function start(body, clock = false) {
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8",
    body: '<!doctype html><meta charset="utf-8">' + body }));
  await page.addInitScript(clock => {
    window.scanTimes = [];
    window.clicks = [];
    window.wakes = 0;
    if (clock) { window.time = Date.now(); Date.now = () => window.time; }
    document.addEventListener("click", e => window.clicks.push(e.target.textContent), true);
    window.addEventListener("focus", e => { if (!e.isTrusted) window.wakes++; });
  }, clock);
  await page.goto("https://muse.ai/");
  await page.evaluate("(" + measured + ")(" + JSON.stringify(policy) + ",1)");
  return page;
}
const pulse = (page, ms = 0) => page.evaluate(ms => {
  if (typeof window.time === "number") window.time += ms;
  window.__museBoardReview.pulse(true, false, false, false, "", true);
  return window.__museBoardReview.status;
}, ms);

try {
  if (!process.env.APPROVAL_BENCHMARK_ONLY) {
    const idle = await start(panel.replace('示例 空闲中', '示例 已连接') + '<main><textarea></textarea></main>', true);
    for (let i = 0; i < 480; i++) {
      if (i === 240) await idle.locator("textarea").fill("保留草稿");
      assert.equal(await pulse(idle, 4000), "waiting", "a connected panel must remain listening");
      assert.equal(await idle.evaluate(() => window.__museBoardReview.connected), true);
      assert.equal(await idle.evaluate(() => window.__museBoardReview.recover(1, Date.now() + 2000)), false);
    }
    assert.equal(await idle.locator("textarea").inputValue(), "保留草稿");
    assert.deepEqual(await idle.evaluate(() => window.clicks), []);
    assert.ok(await idle.evaluate(() => window.wakes > 5), "soft wake must remain active");
    await idle.close();
    console.log("PASS 32 simulated minutes of confirmed connection, retained draft and no reload or tab clicks");

    const pages = await Promise.all(Array.from({ length: 10 }, () => start(panel)));
    await Promise.all(pages.map(page => pulse(page)));
    // Each parked page receives a request while another page is foreground.
    await pages[0].bringToFront();
    await Promise.all(pages.map(async (page, i) => {
      await page.locator("#requests").evaluate((el, html) => el.innerHTML = html, card("request-" + i));
      await page.waitForFunction(() => window.__museBoardReview.clicks === 1);
      assert.deepEqual(await page.evaluate(() => window.clicks), ["允许一次"]);
    }));
    await Promise.all(pages.map(page => page.close()));
    console.log("PASS 10 independent local pages approve without being selected");

    const changed = await start(panel + '<main><article id="inline"></article>' +
      '<div role="log" id="log">虚构消息</div></main>');
    await pulse(changed);
    await changed.locator("#requests").evaluate((el, html) => {
      document.head.insertAdjacentHTML("beforeend", '<style>.invisible{display:none}</style>');
      el.innerHTML = '<div class="invisible" id="reveal">' + html + '</div>';
    }, card("reveal"));
    await changed.waitForTimeout(600);
    assert.equal(await changed.evaluate(() => window.__museBoardReview.clicks), 0);
    await changed.locator("#reveal").evaluate(el => el.classList.remove("invisible"));
    await changed.waitForFunction(() => window.__museBoardReview.clicks === 1);
    // A marked inline card can be mounted inside an article. Wait for the
    // observer without sending a new host pulse or reaching the fallback tick.
    await changed.locator("#inline").evaluate((el, html) => {
      el.innerHTML = '<div data-testid="hatch-inline-approval-card">' + html + '</div>';
    }, card("inline"));
    await changed.waitForFunction(() => window.__museBoardReview.clicks === 2, undefined, { timeout: 2000 });
    await changed.locator("#log").evaluate((el, html) => {
      el.innerHTML = '<div data-testid="hatch-inline-approval-card">' + html + '</div>';
    }, card("excluded-log"));
    await changed.waitForTimeout(500);
    assert.deepEqual(await changed.evaluate(() => window.clicks), ["允许一次", "允许一次"]);
    await changed.evaluate(() => window.__museBoardReview.stop());
    await changed.locator("#requests").evaluate((el, html) => el.innerHTML = html, card("stopped"));
    const scansAfterStop = await changed.evaluate(() => window.scanTimes.length);
    await changed.waitForTimeout(600);
    assert.equal(await changed.evaluate(() => window.scanTimes.length), scansAfterStop);
    assert.equal(await changed.evaluate(() => window.__museBoardReview.clicks), 2);
    await changed.close();
    console.log("PASS relevant visibility changes, inline approval discovery, excluded logs and watcher cleanup");
  }

  const messages = Array.from({ length: 300 }, (_, i) => '<article><p>虚构消息 ' + i +
    '</p><button>复制</button><button>重试</button><button>展开内容</button></article>').join("");
  const page = await start(panel + '<main role="log">' + messages + '<span id="stream">测试</span></main>');
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    window.hostTimer = setInterval(() => window.__museBoardReview.pulse(true, false, false, false, "", false), 4000);
  });
  for (const mode of ["quiet", "unrelated-class-changes", "streaming-text"]) {
    await page.evaluate(mode => {
      window.scanTimes = []; window.changes = 0;
      if (mode !== "quiet") window.changeTimer = setInterval(() => {
        const el = document.getElementById("stream");
        window.changes++;
        if (mode === "streaming-text") el.textContent = "虚构流式文本 " + window.changes;
        else el.classList.toggle("blink");
      }, 80);
    }, mode);
    await page.waitForTimeout(6000);
    const result = await page.evaluate(() => {
      clearInterval(window.changeTimer);
      const values = window.scanTimes;
      return { scans: values.length, totalMs: Number(values.reduce((a, b) => a + b, 0).toFixed(3)),
        changes: window.changes, status: window.__museBoardReview.status, clicks: window.clicks.length };
    });
    console.log(mode, JSON.stringify(result));
    if (!process.env.APPROVAL_BENCHMARK_ONLY) assert.ok(result.scans <= 3,
      "native pulse must coalesce fallback checks and ignore unrelated chat mutations");
    assert.equal(result.clicks, 0);
    await page.waitForTimeout(400);
  }
  await page.evaluate(() => { clearInterval(window.hostTimer); window.scanTimes = []; });
  // After ten seconds without native checks the four-second fallback must resume.
  await page.waitForFunction(() => window.scanTimes.length > 0, undefined, { timeout: 16000 });
  await page.close();
  console.log("PASS page watchdog survives a missing native pulse");
} finally {
  await context.close();
  await browser.close();
}
