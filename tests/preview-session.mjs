// Build an offline shell preview with the same fixture as the desktop regression test.
import { setupDesktop } from "./desktop-fixture.mjs";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
const dir = "dist/assets/";
const names = readdirSync(dir);
const read = (name) => readFileSync(dir + name, "utf8");
const inline = (str) => {
  for (const name of names.filter((n) => /\.(webp|png)$/.test(n))) {
    const url =
      "data:image/" +
      name.split(".").pop() +
      ";base64," +
      readFileSync(dir + name).toString("base64");
    str = str
      .replaceAll('"' + name + '"', '"' + url + '"')
      .replaceAll("./" + name, url)
      .replaceAll("assets/" + name, url);
  }
  return str.replaceAll(
    "/logos/muse.png",
    "data:image/png;base64," +
      readFileSync("dist/logos/muse.png").toString("base64"),
  );
};
const css = inline(read(names.find((n) => /^index-.*\.css$/.test(n))));
const js = inline(read(names.find((n) => /^index-.*\.js$/.test(n))));
let init;
await setupDesktop(
  {
    addInitScript(fn) {
      init = fn.toString();
    },
  },
  true,
);
function preview() {
  const ipc = window.__TAURI_INTERNALS__;
  const invoke = ipc.invoke;
  ipc.invoke = async (cmd, args) => {
    if (cmd === "get_manager_state" && !window.actions.length) {
      await invoke("switch_account", { providerId: "muse", uuid: "row-0" });
    }
    if (
      cmd === "get_manager_state" ||
      cmd === "get_board_state" ||
      cmd === "switch_account" ||
      cmd === "set_muse_auto_approval" ||
      cmd === "set_account_lightweight_chat"
    ) {
      const snapshot = await invoke(cmd, args);
      for (const a of snapshot.accounts) {
        const usage = "已用 " + a.quotaDetail.planUsedPercent + "%";
        a.quotaDetail.planValue = usage;
        a.quotaText = usage;
      }
      return snapshot;
    }
    if (cmd === "muse_review_status" && args.uuid === "row-0")
      return ["waiting", 0];
    if (cmd === "send_direct_message")
      throw new Error("会话预览仅演示布局，无法发送。");
    return invoke(cmd, args);
  };
  let first = true;
  const redraw = () => {
    const btn = document.querySelector(
      '.mb-panel button[aria-label="会话中心"]',
    );
    if (first && btn) {
      first = false;
      btn.click();
      return;
    }
    const stage = document.querySelector(".wx-stage-webview");
    if (!stage || stage.querySelector(".offline-page")) return;
    const html = document.createElement("section");
    const alias = stage.querySelector(".wx-stage-title").textContent;
    html.className = "offline-page";
    html.innerHTML =
      '<div><div class="offline-art"></div><h2></h2><p>这里是独立的 Muse 网页区域。<br>切换左侧账号，或点击上方「审批设置」查看模拟状态。</p></div>';
    const face = document.querySelector(".mb-session.active .mb-face");
    if (face)
      html.querySelector(".offline-art").className +=
        " " + [...face.classList].find((n) => n.startsWith("art-"));
    html.querySelector("h2").textContent = alias;
    stage.append(html);
  };
  new MutationObserver(redraw).observe(document.body, {
    subtree: true,
    childList: true,
  });
}
const html = `<!DOCTYPE html><html lang="zh-CN" data-muse-board><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"><title>Muse Board · 离线会话预览</title><style>${css}
.offline-page{position:absolute;inset:55px 0 0;display:grid;place-items:center;pointer-events:none;color:var(--mb-fg);text-align:center;background:var(--mb-bg)}
.offline-page p{line-height:1.85;color:var(--mb-muted);font-size:13px}.offline-art{width:60px;height:60px;background-position:82% center;background-size:cover;border-radius:16px;margin:auto}
#offline{position:fixed;bottom:10px;right:14px;z-index:10030;pointer-events:none;font:12px system-ui;padding:5px 10px;color:var(--mb-muted);border-radius:6px;background:var(--mb-pane);border:1px solid var(--mb-stroke)}
</style></head><body><div id="app"></div><div id="offline">离线预览 · 模拟账号和审批状态 · 请勿输入真实资料</div><script>(${init})({platform:navigator.platform.startsWith('Win')?'windows':'macos',session:true});(${preview})();</script><script type="module">${js.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;
writeFileSync(process.argv[2] || "../session-preview.html", html);
