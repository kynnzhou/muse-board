// Opt-in frontend endurance test. IPC and media are synthetic, with no native app.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { setupDesktop } from "./desktop-fixture.mjs";

const minutes = Number(process.env.SOAK_MINUTES || 120);
assert.ok(Number.isFinite(minutes) && minutes > 0);
// Freeze the build so another build cannot mix chunk versions during a long run.
const files = new Map(["index.html", ...readdirSync("dist/assets").map(name => "assets/" + name)]
  .map(path => ["/" + path, readFileSync("dist/" + path)]));
const build = createHash("sha256").update(files.get("/index.html")).digest("hex");
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH,
});
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  await setupDesktop(page);
  await page.addInitScript(image => {
    localStorage.setItem("muse.board.layout", "lake");
    localStorage.setItem("maam_language", "en");
    const api = window.__TAURI_INTERNALS__, invoke = api.invoke;
    window.soakIpc = {};
    api.invoke = async (cmd, args) => {
      const action = cmd === "board_workspace" ? args.action : cmd;
      window.soakIpc[action] = (window.soakIpc[action] || 0) + 1;
      if (["send_direct_message", "send_group_message", "studio_create", "task_create"].includes(action)) {
        throw Error("Unexpected dispatch during read-only soak");
      }
      if (action === "asset_list") return Array.from({ length: 300 }, (_, i) => ({
        id: String(i), name: "Synthetic " + i + ".webp", mimeType: "image/webp", sizeBytes: 4096,
        archivedAtMs: 1700000000000, sourceKind: "direct", sourceId: "muse:row-0", sourceMessageId: "image",
      }));
      if (action === "asset_preview") return image;
      if (["employee_list", "studio_list", "access_audit", "access_pending"].includes(action)) return [];
      if (action === "access_list") return { enabled: false, clients: [] };
      if (action === "remote_status") return { enabled: false };
      const result = await invoke(cmd, args);
      // Bound the fixture's diagnostic logs independently of application resources.
      for (const name of ["calls", "actions", "observed"]) window[name].length = 0;
      return result;
    };
  }, "data:image/webp;base64," + readFileSync("src/board/art/1.webp", "base64"));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    if (url.hostname !== "mock.local" || !files.has(path)) return route.abort();
    const types = { html: "text/html", js: "text/javascript", css: "text/css", png: "image/png", webp: "image/webp" };
    return route.fulfill({ body: files.get(path), contentType: types[path.split(".").at(-1)] || "application/octet-stream" });
  });
  await page.goto("https://mock.local/");
  await page.locator(".mb-row").first().waitFor();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  async function sample(label, collect = false) {
    if (collect) await cdp.send("HeapProfiler.collectGarbage");
    const { metrics } = await cdp.send("Performance.getMetrics");
    const data = Object.fromEntries(metrics.filter(metric => ["Nodes", "JSEventListeners", "JSHeapUsedSize", "TaskDuration"].includes(metric.name))
      .map(metric => [metric.name, metric.value]));
    const ipc = await page.evaluate(() => window.soakIpc);
    console.log(JSON.stringify({ label, elapsedSeconds: Math.round((performance.now() - started) / 1000), rounds, collect, ...data, ipc }));
    return data;
  }
  async function navigate(index, selector) {
    await page.locator(".lake-shell > nav > button").nth(index).evaluate(button => button.click());
    await page.locator(selector).first().waitFor();
  }
  async function cycle() {
    await navigate(1, "#app:not([inert])");
    await navigate(2, ".st-scroll");
    await navigate(3, ".lake-gallery li");
    await page.locator(".lake-gallery li:first-child img").waitFor();
    await page.locator(".lake-cover").first().click();
    await page.locator(".lake-lightbox img").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".lake-lightbox").waitFor({ state: "detached" });
    await navigate(4, ".emp-center");
    await navigate(5, ".mb-team");
    await navigate(7, ".aa-main");
    await navigate(0, ".mb-row");
    await page.keyboard.press("Control+k");
    await page.locator(".lake-pop input").fill("Synthetic");
    await page.locator(".lake-results button").first().waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".lake-pop[open]").waitFor({ state: "detached" });
    assert.equal(await page.locator(".lake-shell").count(), 1);
    assert.equal(await page.locator(".mb-panel").count(), 1);
    assert.deepEqual(errors, []);
  }
  let rounds = 0;
  const started = performance.now();
  for (let i = 0; i < 3; i++) await cycle();
  const baseline = await sample("warm", true);
  const deadline = performance.now() + minutes * 60_000;
  let nextSample = performance.now() + 60_000;
  while (performance.now() < deadline) {
    await cycle();
    rounds++;
    if (performance.now() >= nextSample) {
      await sample("natural");
      nextSample = performance.now() + 60_000;
    }
    await page.waitForTimeout(1000);
  }
  await sample("final-natural");
  const final = await sample("final-collected", true);
  assert.ok(final.Nodes <= baseline.Nodes + 50, "Detached nodes accumulated");
  assert.ok(final.JSEventListeners <= baseline.JSEventListeners + 5, "Listeners accumulated");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, build, minutes, rounds, boundaryGcOnly: true }));
} finally { await browser.close(); }
