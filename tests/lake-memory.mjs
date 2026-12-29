// Compare post-warmup cycling with an idle page in isolated browser contexts.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { setupDesktop } from "./desktop-fixture.mjs";

const rounds = Number(process.env.MEMORY_ROUNDS || 1000);
assert.ok(Number.isSafeInteger(rounds) && rounds >= 500);
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH,
});
const pages = [];
async function create() {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, reducedMotion: "reduce" });
  pages.push(page);
  await setupDesktop(page);
  await page.addInitScript(() => {
    localStorage.setItem("muse.board.layout", "lake");
    localStorage.setItem("maam_language", "zh-CN");
    window.cycle = async count => {
      for (let i = 0; i < count; i++) {
        for (const index of [1, 0]) {
          document.querySelectorAll(".lake-shell > nav > button")[index].click();
          let ready = false;
          for (let frame = 0; frame < 200; frame++) {
            await new Promise(requestAnimationFrame);
            if (document.querySelector(index ? "#app:not([inert])" : ".mb-row")) { ready = true; break; }
          }
          if (!ready) throw Error("Navigation did not settle");
        }
      }
    };
  });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    const asset = path.startsWith("/assets/") && /^[A-Za-z0-9_.-]+$/.test(path.slice(8));
    if (url.hostname !== "mock.local" || (path !== "/index.html" && !asset)) return route.abort();
    const types = { html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css", png: "image/png", webp: "image/webp" };
    return route.fulfill({ body: readFileSync("dist" + path), contentType: types[path.split(".").at(-1)] || "application/octet-stream" });
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("https://mock.local/");
  await page.locator(".mb-row").first().waitFor();
  await page.evaluate(() => window.cycle(100));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  return { page, cdp, errors };
}
async function sample(context) {
  await context.cdp.send("HeapProfiler.collectGarbage");
  await context.page.waitForTimeout(120);
  await context.cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = await context.cdp.send("Performance.getMetrics");
  return Object.fromEntries(metrics.filter(metric => ["Nodes", "JSEventListeners", "JSHeapUsedSize"].includes(metric.name)).map(metric => [metric.name, metric.value]));
}
async function snapshot(context, label) {
  if (!process.env.MEMORY_SNAPSHOTS) return;
  const chunks = [];
  const receive = ({ chunk }) => chunks.push(chunk);
  context.cdp.on("HeapProfiler.addHeapSnapshotChunk", receive);
  try {
    await context.cdp.send("HeapProfiler.takeHeapSnapshot");
    writeFileSync(process.env.MEMORY_SNAPSHOTS + "-" + label + ".heapsnapshot", chunks.join(""));
  } finally { context.cdp.off("HeapProfiler.addHeapSnapshotChunk", receive); }
}
try {
  const cycling = await create(), idle = await create();
  const base = { cycling: await sample(cycling), idle: await sample(idle) };
  console.log(JSON.stringify({ round: 0, ...base }));
  await snapshot(cycling, "warm");
  let previous = 0;
  for (const count of [...new Set([20, 100, 200, 500, rounds])].sort((a, b) => a - b)) {
    await cycling.page.evaluate(count => window.cycle(count), count - previous);
    previous = count;
    const current = { cycling: await sample(cycling), idle: await sample(idle) };
    console.log(JSON.stringify({ round: count, ...current }));
    for (const mode of ["cycling", "idle"]) {
      assert.ok(current[mode].Nodes <= base[mode].Nodes + 50, mode + " accumulated detached nodes");
      assert.ok(current[mode].JSEventListeners <= base[mode].JSEventListeners + 5, mode + " accumulated listeners");
    }
  }
  await cycling.page.waitForTimeout(3500);
  console.log(JSON.stringify({ round: "rest", cycling: await sample(cycling), idle: await sample(idle) }));
  await snapshot(cycling, "after");
  await snapshot(idle, "idle");
  assert.deepEqual(cycling.errors, []);
  assert.deepEqual(idle.errors, []);
} finally {
  for (const page of pages) await page.close();
  await browser.close();
}
