import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const { outputFiles } = await build({
  stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import { createRoot } from "react-dom/client";
    import { useEffect } from "react";
    import { deferredPage } from "./src/board/deferredPage";
    const root = createRoot(document.getElementById("root"));
    window.loads = window.mounts = window.unmounts = 0;
    const Panel = ({ label }) => {
      useEffect(() => { window.mounts++; return () => { window.unmounts++; }; }, []);
      return <div data-loaded>{label}</div>;
    };
    const Page = deferredPage(() => {
      window.loads++;
      return new Promise((resolve, reject) => {
        window.complete = () => resolve(Panel);
        window.fail = () => reject(Error("synthetic load failure"));
      });
    });
    window.paint = (show = true, visible = true, label = "Loaded") => root.render(
      show ? <div hidden={!visible}><Page label={label}/></div> : null);
    window.paint();
  ` },
  jsx: "automatic", bundle: true, write: false, format: "iife", define: { "process.env.NODE_ENV": '"production"' },
});

test("deferred pages preserve owners, reuse modules and recover from load errors", async () => {
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "msedge", executablePath: process.env.CHROME_PATH,
  });
  try {
    for (const mode of ["hidden", "disposed", "failure"]) {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      try {
        await page.setContent('<div id="root"></div>');
        await page.addScriptTag({ content: outputFiles[0].text });
        await page.getByRole("status").waitFor();
        if (mode === "failure") {
          await page.evaluate(() => window.fail());
          await page.getByRole("alert").waitFor();
          await page.getByRole("button", { name: /^(Retry|重试)$/ }).click();
          await page.waitForFunction(() => window.loads === 2);
        } else {
          await page.evaluate(mode => window.paint(mode === "hidden", false), mode);
          await page.getByRole("status").waitFor({ state: "hidden" });
        }
        await page.evaluate(() => window.complete());
        if (mode === "hidden") await page.waitForFunction(() => window.mounts === 1);
        if (mode === "disposed") {
          await page.waitForTimeout(30);
          assert.equal(await page.evaluate(() => window.mounts), 0);
        }
        await page.evaluate(() => window.paint(true, true, "Ready"));
        await page.getByText("Ready", { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => window.mounts), 1);
        await page.evaluate(() => window.paint(false));
        await page.locator("[data-loaded]").waitFor({ state: "detached" });
        await page.evaluate(() => window.paint());
        await page.locator("[data-loaded]").waitFor();
        assert.deepEqual(await page.evaluate(() => [window.loads, window.mounts, window.unmounts]), [mode === "failure" ? 2 : 1, 2, 1]);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
