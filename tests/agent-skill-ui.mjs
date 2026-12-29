import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Only the component runs here. The picker and workspace never reach the desktop.
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { createRoot } from "react-dom/client";
      import "./src/board/board.css";
      import { AgentSkill } from "./src/board/AgentSkill";
      window.calls = [];
      window.__TAURI_INTERNALS__ = {invoke: async (command, payload) => {
        window.calls.push([command, payload]);
        if (command === "pick_download_directory") return window.folder ?? null;
        if (command !== "board_workspace") throw Error(command);
        if (window.failure) throw window.failure;
        if (window.delay) await new Promise(resolve => { window.finish = resolve; });
        const zip = payload.action === "skill_export_zip";
        return {path: payload.args.directory + "/muse-board" + (zip ? ".zip" : "")};
      }};
      createRoot(document.getElementById("root")).render(<AgentSkill />);
    `,
    loader: "tsx",
    resolveDir: process.cwd(),
  },
  jsx: "automatic", bundle: true, write: false, outdir: "out", loader: { ".webp": "dataurl" },
});
const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : "msedge",
  executablePath: process.env.CHROME_PATH,
  headless: true,
});
try {
  for (const locale of ["zh-CN", "en"]) {
    const en = locale === "en";
    const page = await browser.newPage({ locale, viewport: { width: 320, height: 630 } });
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.setDefaultTimeout(6000);
    await page.route("**/*", route => route.abort());
    await page.setContent('<!doctype html><div class="mb-panel" style="display:block" id="root"></div>');
    for (const file of outputFiles) {
      if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
      if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
    }
    const install = page.getByRole("button", { name: en ? "Install skill" : "安装技能" });
    const zip = page.getByRole("button", { name: en ? "Export ZIP" : "导出 ZIP" });
    const status = page.getByRole("status");
    const alert = page.getByRole("alert");
    const calls = () => page.evaluate(() => window.calls);
    const picker = ["pick_download_directory", { currentDirectory: null }];
    await install.click();
    assert.deepEqual(await calls(), [picker]);
    assert.equal(await alert.count(), 0);

    const directory = "D:/技能 folder/" + "long".repeat(30);
    await page.evaluate(dir => { window.folder = dir; window.delay = true; }, directory);
    await install.click();
    await page.waitForFunction(() => !!window.finish);
    assert.ok(await install.isDisabled() && await zip.isDisabled());
    await page.evaluate(() => { window.finish(); window.delay = false; });
    assert.equal(await status.locator("code").textContent(), directory + "/muse-board");
    assert.match(await status.innerText(), en ? /Installed/ : /安装成功/);
    assert.deepEqual((await calls()).slice(-2), [picker,
      ["board_workspace", { action: "skill_install", args: { directory } }],
    ]);
    assert.ok(await page.locator(".agent-skill").evaluate(el => el.scrollWidth <= el.clientWidth));

    await page.evaluate(() => { window.failure = "skill_exists"; });
    await zip.click();
    assert.match(await alert.innerText(), en ? /already exists/ : /已存在/);
    assert.equal(await status.count(), 0);
    await page.evaluate(() => { window.failure = null; });
    await zip.click();
    assert.equal(await status.locator("code").textContent(), directory + "/muse-board.zip");
    assert.match(await status.innerText(), en ? /Exported/ : /导出成功/);
    assert.deepEqual((await calls()).slice(-2), [picker,
      ["board_workspace", { action: "skill_export_zip", args: { directory } }],
    ]);
    assert.equal(await alert.count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
    console.log("Agent skill UI passed", locale);
  }
} finally {
  await browser.close();
}
