import { setupDesktop } from "./desktop-fixture.mjs";
import { mkdirSync } from "node:fs";
const shots = process.env.MUSE_SHOTS || "../board-shots";
mkdirSync(shots, { recursive: true });
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1360, height: 860 } });
page.setDefaultTimeout(3000);
try {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (url.host !== "mock.local" || file.includes("..")) return route.abort();
    try {
      return route.fulfill({
        body: readFileSync("dist/" + file),
        contentType: file.endsWith("html")
          ? "text/html"
          : file.endsWith("js")
            ? "application/javascript"
            : file.endsWith(".css")
              ? "text/css"
              : file.endsWith("webp")
                ? "image/webp"
                : file.endsWith("png")
                  ? "image/png"
                  : "image/svg+xml",
      });
    } catch {
      return route.abort();
    }
  });
  await setupDesktop(page, true);
  const click = async (name) =>
    page
      .locator(".mb-panel")
      .getByRole("button", { name, exact: true })
      .click();
  const board = () => page.waitForSelector(".mb-panel");
  await page.addInitScript(() => document.addEventListener("readystatechange", () => {
    localStorage.setItem("muse.autoUpdates", "off");
    const original=window.__TAURI_INTERNALS__.invoke;
    window.mockUpdate={calls:[],mode:"error",reservations:{accounts:[],running:0}};
    window.__TAURI_INTERNALS__.invoke=async (cmd,args)=>{
      const test=window.mockUpdate;
      if(cmd==="board_workspace" && args.action==="task_schedule")
        return {paused:false,limit:5,perAccount:1,proxyFailures:[],modes:{}};
      if(cmd==="board_workspace" && args.action==="task_reservations") {
        if(test.mode==="offline") throw new Error("offline");
        return test.reservations;
      }
      if(cmd==="check_for_updates") {
        test.calls.push("check");
        if(test.mode==="error") throw new Error("连接 GitHub 失败，请检查网络后重试");
        const available=test.mode!=="latest";
        return {currentVersion:"0.11.0",latestVersion:available?"0.12.0":"0.11.0",hasUpdate:available,
          releaseNotes:available?"优化多人协作\n修复会话列表显示问题\n<img src=x onerror=alert(1)>":"",
          size:available?21341234:null,pubDate:available?"2026-12-26T00:00:00Z":null};
      }
      if(cmd==="download_and_install_update"){
        test.calls.push(args.request);
        if(test.mode==="invalid") throw new Error("签名校验失败，已阻止安装");
        if(args.request.action==="install") return test.mode==="busy" ? {status:"busy",message:"还有任务执行中"} : {status:"restarting"};
        await new Promise(resolve=>{test.finish=resolve;});
        return {status:"ready"};
      }
      return original(cmd,args);
    };
  }, {once:true}));
  await page.goto("http://mock.local/");
  await board();
  await page.evaluate(()=>localStorage.removeItem("muse.autoUpdates"));
  const modal=page.locator(".mb-update");
  const shot=async (name)=> { await page.waitForTimeout(320); await modal.screenshot({path:shots+"/"+name+".png"}); };
  const mode=async value=>page.evaluate(v=>window.mockUpdate.mode=v,value);
  const hit=async name=>modal.getByRole("button",{name,exact:true}).click();
  await click("检查更新");
  await modal.getByText(/连接 GitHub 失败/).waitFor();
  await modal.locator("#mb-auto-check").uncheck();
  assert.equal(await page.evaluate(()=>localStorage.getItem("muse.autoUpdates")),"off");
  await mode("latest");
  await hit("重试");
  await modal.getByText("已是最新版本").waitFor();
  await shot("updated");
  await hit("关闭");
  await board();
  await mode("invalid");
  await click("应用设置");
  await page.locator(".settings-nav-footer [data-mb-update]").click();
  await modal.getByText("发现新版本").waitFor();
  assert.equal(await modal.locator(".mb-release-notes img").count(),0);
  await shot("available");
  await hit("下载更新");
  await modal.getByText(/签名校验失败/).waitFor();
  assert.equal(await modal.getByText("安装并重启").count(),0);
  await mode("ok");
  await hit("下载更新");
  await hit("后台下载");
  await page.locator("#settings-close-x-btn").click();
  await board();
  await page.evaluate(()=>window.mockUpdate.finish());
  await page.locator(".mb-panel").getByText("待安装",{exact:true}).waitFor();
  await click("检查更新");
  await modal.getByText("新版已准备好").waitFor();
  await shot("ready");
  const list=()=>page.evaluate(()=>window.mockUpdate.calls.filter(v=>v.action));
  const request={version:"0.12.0",action:"download"};
  assert.deepEqual(await list(),[request,request]);
  // Pending approval reserves an account without consuming a running slot.
  await page.evaluate(()=>window.mockUpdate.reservations={accounts:["row-1"],running:0});
  await hit("安装并重启");
  await modal.getByRole("alert").filter({hasText:"等待审批"}).waitFor();
  await page.evaluate(()=>window.mockUpdate.reservations={accounts:[],running:0});
  await mode("offline");
  await hit("安装并重启");
  await modal.getByRole("alert").filter({hasText:"无法确认任务状态"}).waitFor();
  await mode("ok");
  const studio = paused => page.evaluate(paused=>localStorage.setItem("muse-board.studio.queue.v1",
    JSON.stringify([{paused,jobs:[{status:"queued"}]}])),paused);
  await studio(false);
  await hit("安装并重启");
  await modal.getByRole("alert").filter({hasText:"排队"}).waitFor();
  assert.deepEqual(await list(),[request,request]);
  await studio(true);
  await mode("busy");
  await hit("安装并重启");
  await modal.getByText("还有任务执行中").waitFor();
  await mode("ok");
  await hit("安装并重启");
  await modal.getByText("正在安装更新").waitFor();
  assert.deepEqual((await list()).at(-1),{version:"0.12.0",action:"install"});
  await page.evaluate(()=>localStorage.setItem("maam_language", "en"));
  await page.reload();
  await board();
  await mode("ok");
  await click("Check for updates");
  await hit("Download update");
  await page.evaluate(()=>window.listeners["update-progress"]({payload:{
    stage:"verifying",message:"正在校验签名与版本",downloaded:100,total:100,percent:100,
  }}));
  await modal.getByText("Verifying signature and version").waitFor();
  await page.evaluate(()=>window.mockUpdate.finish());
  await modal.getByText("Update ready",{exact:true}).waitFor();
  await page.evaluate(()=>window.mockUpdate.reservations={accounts:["row-0"],running:1});
  await hit("Install and restart");
  await modal.getByRole("alert").filter({hasText:"awaiting approval"}).waitFor();
  assert.deepEqual(await list(),[request]);
  assert.deepEqual(errors,[]);
  console.log("UPDATES PASS");
} catch(e){console.error((await page.locator("body").innerText()).slice(-420)); throw e;}
finally {await browser.close()}
