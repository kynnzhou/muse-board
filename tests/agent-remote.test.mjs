import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Only this component and an in-memory IPC double. No app, listeners or network.
test("AgentRemote requires consent, shows session state and stops every mode", async (t) => {
  const { outputFiles } = await build({
    bundle: true, write: false, outdir: "out", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
        import { createRoot } from "react-dom/client";
        import { AgentRemote } from "./src/board/AgentRemote";
        import { setLanguage } from "./src/i18n";
        const root = createRoot(document.getElementById("app"));
        window.render = (lang) => {
          setLanguage(lang);
          root.render(<AgentRemote />);
        };
        window.calls = [];
        window.statusData = { enabled: true, mode: null, origin: null, port: null, issue: null };
        window.__TAURI_INTERNALS__ = { invoke: async (cmd, {action, args}) => {
          if (cmd !== "board_workspace") throw Error("unexpected command");
          if (action === "remote_status") return { ...window.statusData };
          window.calls.push({action, args});
          if (action === "remote_start") {
            window.statusData = { enabled: true, mode: args.mode, origin: args.origin ?? null, port: args.port ?? 41800 };
          } else if (action === "remote_stop") {
            window.statusData = { enabled: true, mode: null };
          } else throw Error("unexpected action");
          return { ...window.statusData };
        }};
        window.render("zh-CN");
      ` },
  });
  const browser = await chromium.launch({
    // GitHub's Ubuntu runner ships Chrome, but npm ci does not install Playwright browsers.
    executablePath: process.env.CHROME_PATH,
    channel: !process.env.CHROME_PATH && process.env.GITHUB_ACTIONS === "true" && process.platform === "linux" ? "chrome" : undefined,
    headless: true,
    args: ["--disable-background-networking", "--disable-component-update"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 360, height: 720 } });
  page.setDefaultTimeout(6000);
  await page.setContent('<main class="mb-panel"><div id="app"></div></main>');
  for (const file of outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
  }
  await page.getByText("已关闭").waitFor();
  await page.getByText("配置远程接入").click();
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.evaluate(() => window.render("en"));
  const start = page.getByRole("button", { name: "Start session" });
  const stop = page.getByRole("button", { name: "Stop access" });
  const consent = page.getByRole("checkbox");
  const tunnel = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  for (const mode of ["lan", "domain", "named", "quick"]) {
    if (mode !== "lan") await page.locator("summary").click();
    await page.getByRole("combobox").selectOption(mode);
    assert.equal(await start.isDisabled(), true);
    const expected = { mode, confirmed: true };
    if (mode !== "quick") {
      expected.origin = mode === "lan" ? "https://board.home.arpa" : "https://board.example";
      await consent.check();
      await page.getByLabel("HTTPS origin for clients").fill(expected.origin);
      assert.equal(await consent.isChecked(), false);
    }
    if (mode === "named") {
      expected.directory = "C:/example folder";
      expected.tunnel = tunnel;
      await page.getByLabel("Locally managed tunnel UUID").fill(tunnel);
      await page.getByLabel("Absolute path", { exact: false }).fill(expected.directory);
    } else if (mode !== "quick") {
      expected.port = 18762;
    }
    await consent.check();
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    await start.click();
    await stop.waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { action: "remote_start", args: expected });
    if (mode === "quick") await page.getByText(/Connecting…/).waitFor();
    else await page.getByText(expected.origin, { exact: true }).waitFor();
    await stop.click();
    await page.getByText("Off", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { action: "remote_stop", args: {} });
  }
  await page.evaluate(() => { window.statusData.enabled = false; });
  await page.getByText(/Enable local MCP/).waitFor();
  assert.equal(await start.count(), 0);
});
