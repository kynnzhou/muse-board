// Production-bundle navigation timings with synthetic IPC, including HotDist imports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { setupDesktop } from "./desktop-fixture.mjs";

const html = readFileSync("dist/index.html", "utf8");
const entryJs = JSON.parse(html.match(/var builtinJs = ("[^"]+");/)[1]);
const entryCss = JSON.parse(html.match(/var builtinCss = (\[[^;]+\]);/)[1]);
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH,
});
try {
  for (const mode of ["builtin", "hot", "fallback"]) {
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, reducedMotion: "reduce" });
    const files = [], errors = [];
    try {
      await setupDesktop(page);
      await page.addInitScript(() => {
        localStorage.setItem("muse.board.layout", "lake");
        localStorage.setItem("maam_language", "zh-CN");
        const api = window.__TAURI_INTERNALS__, invoke = api.invoke;
        api.invoke = (cmd, args) => cmd === "board_workspace" && ["asset_list", "employee_list", "studio_list"].includes(args.action)
          ? Promise.resolve([]) : invoke(cmd, args);
      });
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        const hot = url.hostname === "hotdist.localhost";
        if (hot && url.pathname === "/__boot__.json") return route.fulfill({
          contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" },
          body: JSON.stringify({ entryJs, entryCss, bundleVersion: "synthetic" }),
        });
        if (hot && url.pathname === "/__rollback__") return route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
        if (hot && mode === "fallback" && url.pathname === entryJs) return route.fulfill({ status: 503, headers: { "Access-Control-Allow-Origin": "*" }, body: "" });
        if (!["mock.local", "tauri.localhost", "hotdist.localhost"].includes(url.hostname)) return route.abort();
        const path = url.pathname === "/" ? "/index.html" : url.pathname;
        if (!/^\/(?:index\.html|assets\/[\w.-]+)$/.test(path)) return route.abort();
        const body = readFileSync("dist" + path);
        files.push({ path, hot, bytes: body.length });
        const types = { html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css", png: "image/png", webp: "image/webp" };
        return route.fulfill({ body, contentType: types[path.split(".").at(-1)] || "application/octet-stream", headers: { "Access-Control-Allow-Origin": "*" } });
      });
      const start = performance.now();
      await page.goto(mode === "builtin" ? "https://mock.local/" : "https://tauri.localhost/");
      await page.locator(".mb-row").first().waitFor();
      const startupMs = Math.round(performance.now() - start);
      const initial = files.slice();
      if (process.env.STARTUP_EXPECT_SPLIT !== "0") assert.ok(!initial.some(file => /\/(?:Studio|Assets|Employees|Team|AgentAccess)-/.test(file.path)), "Non-startup page was loaded eagerly");
      const times = {};
      for (const [label, selector] of [["创作台", ".st-scroll"], ["素材库", ".mb-assets"], ["员工", ".emp-center"], ["团队中心", ".mb-team"], ["外部接入", ".aa-main"]]) {
        const before = performance.now();
        await page.locator(".lake-shell > nav").getByRole("button", { name: label, exact: true }).click();
        await page.locator(selector).waitFor();
        times[label] = Math.round(performance.now() - before);
      }
      assert.equal(await page.locator(".st-scroll").count(), 1, "Studio queue owner was unmounted");
      if (mode === "hot") {
        assert.ok(files.filter(file => /\.(?:js|css)$/.test(file.path)).every(file => file.hot), "A hot import used the built-in origin");
      }
      if (mode === "fallback") {
        assert.equal(await page.locator('link[data-hot-css="1"]').count(), 0);
        assert.ok(files.some(file => !file.hot && file.path === entryJs));
      }
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ mode, startupMs, initialBytes: initial.reduce((sum, file) => sum + file.bytes, 0), initialJsBytes: initial.filter(file => file.path.endsWith(".js")).reduce((sum, file) => sum + file.bytes, 0), firstOpenMs: times }));
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
