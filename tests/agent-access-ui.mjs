import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const { outputFiles } = await build({
  stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import {createRoot} from "react-dom/client";
    import {AgentAccess} from "./src/board/AgentAccess";
    import {setLanguage} from "./src/i18n";
    import "./src/board/board.css";
    setLanguage(navigator.language.startsWith("en") ? "en" : "zh-CN");
    const issuer = "https://board.example";
    const pending = ["abcdefgh123", "11111111222"].map(id => ({ id, name:"Editor", scope:"generate", issuer,
      redirect:"https://client.example/"+"a".repeat(160), expiresAt:Date.now()+60000 }));
    const clients = [{id:"agent_12345678", name:"Editor", scope:"read", issuer, createdAt:1,
      expiresAt:Date.now()+60000, refreshUntil:Date.now()+120000}];
    window.__TAURI_INTERNALS__ = {invoke:async (cmd,{action,args}) => {
      if (cmd !== "board_workspace") throw Error(cmd);
      if (action === "access_list") return structuredClone({enabled:true,clients,endpoint:issuer+"/mcp",limitPerMinute:60});
      if (action === "access_audit") return [];
      if (action === "access_pending") return structuredClone(pending);
      if (action === "remote_status") return {enabled:true};
      if (action === "access_decide") {
        const index = pending.findIndex(r => r.id === args.id);
        if (index < 0) throw Error(args.id);
        if (args.allow) { pending[index].approved = true; return {pin:"012345"}; }
        pending.splice(index,1); return {};
      }
      if (action === "access_revoke" && args.id === clients[0].id) {clients[0].revokedAt=Date.now();return true;}
      throw Error(action);
    }};
    createRoot(document.querySelector("#root")).render(<AgentAccess/>);
  ` },
  jsx:"automatic", bundle:true, write:false, outdir:"out", loader:{".webp":"dataurl",".png":"dataurl"},
});

test("Agent access keeps the right pairing code and revokes a client at 320px", async t => {
  const browser = await chromium.launch({channel:process.env.CHROME_PATH ? undefined : "msedge", executablePath:process.env.CHROME_PATH});
  t.after(() => browser.close());
  for (const locale of ["en-US", "zh-CN"]) {
    const en = locale === "en-US";
    const page = await browser.newPage({locale, viewport:{width:320,height:680}});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    await page.route("**/*", route => route.fulfill({contentType:"text/html", body:'<div class="mb-panel" style="grid-template-rows:minmax(0,1fr)" id="root"></div>'}));
    await page.goto("https://board.invalid/");
    for (const f of outputFiles) {
      if (f.path.endsWith(".js")) await page.addScriptTag({content:f.text});
      else if (f.path.endsWith(".css")) await page.addStyleTag({content:f.text});
    }
    const request = page.locator(".aa-request");
    await request.first().getByText(en ? "Approve and show code" : "批准并显示配对码").click();
    await request.first().getByText("012345").waitFor();
    await request.last().getByText(en ? "Deny" : "拒绝").click();
    await request.nth(1).waitFor({state:"detached"});
    await request.first().getByText("012345").waitFor();
    assert.deepEqual(await page.locator(".aa-main, .aa-guide, .aa-request, .aa-client").evaluateAll(nodes =>
      nodes.filter(n => n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().right > innerWidth + 1).map(n => n.className)), []);
    await page.getByRole("button", {name:en ? "Revoke Editor 12345678" : "撤销 Editor 12345678"}).click();
    await page.getByRole("button", {name:en ? "Confirm revocation" : "确认撤销"}).click();
    await page.getByText(en ? "Revoked" : "已撤销", {exact:true}).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
});
