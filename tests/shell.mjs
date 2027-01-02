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
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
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
  await page.goto("http://mock.local/");
  await board();
  await click("账号管理");
  await page.locator(".mb-row").first().click();
  await click("打开 Muse 网页");
  await page.waitForSelector(".wx-stage-webview");
  await page.mouse.move(780, 350);
  await page.waitForTimeout(400);
  const snap = async (name) => {
    await page.evaluate(() => {
      const stage = document.querySelector(".wx-stage-webview");
      if (!stage || stage.querySelector(".mock-webview")) return;
      const label = document.createElement("div");
      label.className = "mock-webview";
      label.style.cssText =
        "position:absolute;inset:55px 0 0;display:grid;place-items:center;background:var(--mb-bg);color:var(--mb-muted);font-size:13px;pointer-events:none";
      label.innerText = "Muse 网页区域  ·  本地模拟";
      stage.append(label);
    });
    await page.screenshot({ path: shots + "/" + name + ".png" });
  };
  await snap("session");
  const bar = await page.locator(".glass-topbar").boundingBox();
  const logo = await page.locator(".glass-topbar-brand-img").boundingBox();
  assert.equal(bar.height, 54);
  assert.ok(Math.abs(logo.y + logo.height / 2 - (bar.y + bar.height / 2)) <= 1);
  if ((process.env.BOARD_PLATFORM || "macos") === "macos") {
    const zoom = Number(process.env.BOARD_ZOOM || 100) / 100;
    const rightEdge = 28 * zoom + 2 * 20 + 14;
    assert.ok(logo.x * zoom - rightEdge >= 9.9, "Logo must clear native window buttons");
  } else {
    assert.equal(logo.x, 14);
  }
  assert.equal(await page.locator(".mb-session").count(), 5);
  const allText = await page.locator("body").innerText();
  assert.doesNotMatch(
    allText,
    /叠号|ldjx7|赞助|福利|抽奖|点击打开会话|号同IP/i,
  );
  for (const status of [
    "待命",
    "审批处理中",
    "手动审批",
    "需要处理",
    "需重新登录",
  ])
    assert.ok(allText.includes(status));
  assert.deepEqual(
    await page.evaluate(() => [...new Set(window.observed)].sort()),
    ["row-1", "row-2", "row-3"],
  );
  const legible = () =>
    page
      .locator(".mb-name-line b")
      .evaluateAll((nodes) =>
        nodes.every((n) => n.scrollWidth <= n.clientWidth + 1),
      );
  assert.ok(await legible());
  const layoutOK = async () =>
    page.waitForFunction(() => {
      const bounds = window.bounds;
      const left = document
        .querySelector(".wx-stage-webview")
        ?.getBoundingClientRect().left;
      const bottom = document
        .querySelector(".wx-stage-header")
        ?.getBoundingClientRect().bottom;
      return (
        bounds &&
        Math.abs(bounds.width - left - 1) < 1 &&
        Math.abs(bounds.topOffset - bottom) < 1
      );
    });
  await layoutOK();
  await page.locator(".mb-pane-toggle").click();
  await page.waitForFunction(() => window.bounds?.width < 5);
  await layoutOK();
  await page.locator(".mb-pane-toggle").click();
  await page.waitForFunction(() => window.bounds?.width > 200);
  await layoutOK();
  await page.locator("#desktop-search-input").focus();
  for (const [status, label, hint] of [
    ["retained", "结束未确认", "停止无待办"],
    ["panelClosed", "待命", "侧栏关闭"],
    ["panelUnavailable", "需要处理", "唯一可靠"],
    ["standby", "待命", "3 分钟"],
    ["standbyLoaded", "待命", "停止自动唤醒"],
    ["discoveryUnknown", "待办待检查", "失败后退避"],
    ["demandApproval", "审批处理中", "已有授权"],
    ["completionUnknown", "结束未确认", "页面保留"],
    ["taskSettling", "处理中", "安静 3 分钟"],
    ["recoveryExhausted", "需要处理", "3 次"],
    ["foregroundIdle", "待命", "不主动唤醒"],
    ["idleWatching", "连接恢复中", "8 秒"],
    ["idleCheck", "连接恢复中", "30 秒"],
    ["idleStalled", "连接恢复中", "错峰刷新"],
    ["panelStalled", "连接恢复中", "未加载"],
    ["viewStalled", "连接恢复中", "自动刷新一次"],
    ["holdProgress", "暂缓恢复", "进度条"],
    ["verifyingReload", "连接恢复中", "重新加载"],
    ["checkingConnection", "连接恢复中", "60 秒"],
    ["cooldown", "连接恢复中", "10 分钟"],
  ]) {
    await page.evaluate((value) => { window.report = value; }, status);
    await page.waitForFunction(([text, help]) => {
      const row = document.querySelector("[data-muse-watch]");
      return row?.innerText.includes(text) && row.title.includes(help);
    }, [label, hint], { timeout: 8000 });
  }
  for (const [error, checking, text, hint] of [
    [null, true, "正在检查待办", "正在检查待办"],
    ["connect_timeout", false, "待办检查异常", "待办连接建立超时"],
  ]) {
    await page.evaluate(({error, checking}) => {
      window.report = "discoveryUnknown";
      window.discoveryHealth = {error, checking, failures: error ? 1 : 0,
        checkedAtMs: 0, lastSuccessAtMs: 0, nextCheckAtMs: Date.now() + 180000};
    }, {error, checking});
    await page.waitForFunction(([text, hint]) => {
      const row = document.querySelector("[data-muse-watch]");
      return row?.innerText.includes(text) && row.title.includes(hint);
    }, [text, hint], {timeout: 8000});
  }
  await page.evaluate(() => { window.discoveryHealth = undefined; });
  await page.evaluate(() => { window.report = "holdDraft"; });
  await page.waitForFunction(() => {
    const row = document.querySelector("[data-muse-watch]");
    return row?.innerText.includes("暂缓恢复") && row.title.includes("保存草稿");
  }, null, { timeout: 8000 });
  await page.evaluate(() => {
    window.report = "paused";
  });
  await page.waitForFunction(
    () =>
      document.querySelector("[data-muse-watch]")?.innerText.includes("已暂停"),
    null,
    { timeout: 8000 },
  );
  assert.equal(
    await page.evaluate(() => document.activeElement.id),
    "desktop-search-input",
  );
  await page.evaluate(() => {
    window.report = "";
  });
  await page.waitForFunction(
    () =>
      document.querySelector("[data-muse-watch]")?.innerText.includes("待命"),
    null,
    { timeout: 8000 },
  );
  await page.locator(".mb-groups summary").click();
  await page.locator('[data-account-group-filter="主力号"]').click();
  assert.equal(await page.locator(".mb-session").count(), 1);
  await page.locator(".mb-groups summary").click();
  await page.locator(".mb-groups button").first().click();
  assert.equal(await page.locator(".mb-session").count(), 5);
  await page.locator(".mb-session").first().hover();
  await page.locator(".mb-tools button[data-desktop-pin-id]").first().click();
  await page.locator(".mb-session.pinned").waitFor();
  await page.mouse.move(730, 350);
  await snap("session");
  await page.locator('[data-appearance-theme="dark"]').first().click();
  await page.waitForTimeout(200);
  await snap("session-dark");
  await page.locator('[data-appearance-theme="light"]').first().click();
  await page.locator(".mb-platforms summary").click();
  await snap("session-menu");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 760, height: 520 });
  await layoutOK();
  assert.ok(await legible());
  await snap("session-small");
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.locator('[data-switch-uuid="row-1"] .mb-session-main').click();
  await page.waitForFunction(() =>
    document.querySelector(".wx-stage-title")?.textContent.includes("文章002"),
  );
  await page.locator(".mb-shield").click();
  await board();
  await page.locator(".mb-detail .mb-person").getByText("文章002").waitFor();
  await click("会话中心");
  await page.locator(".mb-platforms summary").click();
  await page.locator('[data-chat-filter="all"]').click();
  const plus = page.locator("#desktop-quick-plus-btn");
  const menu = page.locator(".wx-plus-menu");
  const create = menu.getByText("发起多 AI 群聊", { exact: true });
  const dialog = page.locator(".group-modal-card");
  await plus.click();
  await page.locator("#desktop-quick-backdrop").click({ position: { x: 5, y: 30 } });
  await menu.waitFor({ state: "hidden" });
  for (const width of [760, 1360]) {
    await page.setViewportSize({ width, height: width === 760 ? 520 : 860 });
    await plus.click();
    // Real pointer clicks must reach the menu above its transparent backdrop.
    await create.click();
    await dialog.waitFor();
    assert.equal(await dialog.locator("[data-toggle-group-member]").count(), 4);
    if (width === 760) await dialog.locator("#modal-cancel-btn").click();
  }
  await dialog.locator("#modal-group-name-input").fill("开发组");
  for (let i = 0; i < 4; i++) {
    await dialog.locator(`[data-member-uuid="row-${i}"]`).click();
  }
  await snap("group-create");
  await dialog.locator("#modal-confirm-btn").click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator('[data-workflow-mode="commander"]').click();
  const commander = page.locator("#group-commander-select");
  await commander.selectOption("muse::row-1");
  assert.deepEqual(await page.locator("[data-relay-hops]").allTextContents(), ["1轮", "2轮", "3轮"]);
  await page.locator('[data-relay-hops="1"]').click();
  await page.locator('[data-relay-hops="1"].active').waitFor();
  await page.locator('[data-relay-hops="3"]').click();
  await page.locator('[data-relay-hops="3"].active').waitFor();
  assert.equal(await commander.inputValue(), "muse::row-1");
  const actions = await page.evaluate(() => window.actions);
  const groups = actions.filter((item) => item.cmd === "create_group_chat");
  assert.equal(groups.length, 1);
  assert.equal(groups[0].args.name, "开发组");
  assert.equal(groups[0].args.members.length, 4);
  assert.deepEqual(actions.at(-1).args.commander, { providerId: "muse", uuid: "row-1" });
  assert.equal(actions.at(-1).args.maxRelayHops, 3);
  await page.getByText(/最多返工 2 次/).first().waitFor();
  await snap("group-commander");
  await page.locator('[data-relay-hops="1"]').click();
  await page.locator('[data-relay-hops="1"].active').waitFor();
  const beforeReview = await page.evaluate(() => window.actions);
  // Snapshot labels are normalized by the backend, including Beta 6 history.
  const refusal = "抱歉，我暂时无法帮你完成这一请求。还有其他问题需要帮助吗？";
  const row = (id, n, content, kind = "commander_worker") => ({
    id, role: "assistant", content, status: "done", targets: [], hopDepth: 1,
    sender: { providerId: "muse", uuid: "row-" + n }, senderName: "成员" + n,
    createdAtMs: Date.now(), task: { kind, userMsgId: "goal" },
    stageLabel: kind === "commander_summary" ? "指挥汇总 · R1 · 指挥官拒答 · 未验收" : "指挥派单 · R1",
  });
  const messages = [
    { ...row("old", 0, "历史任务"), task: { kind: "commander_worker", userMsgId: "old-goal" } },
    { id: "goal", role: "user", content: "写一份书店开业活动策划", targets: [], createdAtMs: Date.now() },
    { ...row("poster", 0, "海报以暖色灯光和书店的橱窗为主画面。".repeat(260)),
      media: Array.from({ length: 6 }, (_, i) => ({ kind: "file", url: "", name: "草稿" + i + ".txt" })) },
    { ...row("poster-delivery", 0, "最终交付正文：暖色灯光下的书店橱窗。\n```note_action\n{\"secret\":\"hide\"}\n```", "reply"),
      replyToId: "poster", task: { kind: "reply", userMsgId: "goal" },
      media: [{ kind: "file", url: "", name: "成稿.txt" }],
      noteActions: [{ id: "note-1", kind: "append", status: "executed", title: "笔记动作" }] },
    row("intro", 2, "街角新开了一家书店。周末来读第一本书。"),
    row("video", 3, "三镜脚本，先从玻璃门上的倒影开始。"),
    row("first", 1, refusal, "commander_summary"),
    row("last", 1, refusal, "commander_summary"),
  ];
  await page.evaluate((data) => window.setGroupMessages(data), messages);
  await page.locator(".review-sources").waitFor();
  assert.equal(await page.locator(".review-warn").count(), 2);
  assert.equal(await page.getByText(refusal, { exact: true }).count(), 2);
  assert.equal(await page.getByText("重新汇总", { exact: true }).count(), 1);
  assert.equal(await page.locator("[data-retry-msg-id]").getAttribute("data-retry-msg-id"), "last");
  assert.equal(await page.locator(".review-source").count(), 3);
  assert.equal(await page.locator(".group-round-chip.warn .group-round-badge").textContent(), "汇总未完成");
  const posterSource = page.locator('[data-review-source="poster-delivery"]');
  assert.match(await posterSource.textContent(), /最终交付正文/);
  assert.match(await posterSource.textContent(), /7 个附件/);
  assert.doesNotMatch(await posterSource.textContent(), /note_action|hide/);
  await snap("group-refused");
  await page.setViewportSize({ width: 760, height: 570 });
  await page.locator('[data-retry-msg-id="last"]').evaluate((el) => el.scrollIntoView({ block: "end" }));
  await snap("group-refused-small");
  assert.ok(await page.locator(".review-sources").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await posterSource.click();
  await page.locator('[data-msg-id="poster-delivery"].is-search-hit').waitFor();
  assert.deepEqual(await page.evaluate(() => window.actions), beforeReview);
  await page.setViewportSize({ width: 1360, height: 860 });
  const tool = { ...row("tool", 1, "", "reply"), replyToId: "last", stageLabel: "读取笔记" };
  await page.evaluate((data) => window.setGroupMessages(data), [
    ...messages, { ...tool, status: "waiting_approval" },
  ]);
  await page.locator(".review-sources").waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-retry-msg-id]").count(), 0);
  await page.evaluate((data) => window.setGroupMessages(data), [
    ...messages, { ...tool, content: refusal },
  ]);
  await page.locator(".review-sources").waitFor();
  assert.equal(await page.locator(".group-round-chip.warn .group-round-badge").textContent(), "汇总未完成");
  assert.equal(await page.locator("[data-retry-msg-id]").count(), 1);
  await page.evaluate((data) => window.setGroupMessages(data), [
    ...messages, { ...row("pending", 1, "", "commander_summary"), status: "waiting_approval", stageLabel: "重新汇总 · R1" },
  ]);
  await page.locator(".review-sources").waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-retry-msg-id]").count(), 0);
  await page.evaluate(() => window.setGroupMessages([]));
  await page.locator('[data-workflow-mode="a2a_relay"]').click();
  await page.locator('[data-relay-hops="5"]').click();
  await page.locator('[data-relay-hops="5"].active').waitFor();
  assert.deepEqual(errors, []);
  console.log("SHELL PASS");
} catch (e) {
  const snapshot = await page.locator("body").innerText().catch(() => "Page unavailable while collecting failure details");
  console.log(snapshot.slice(0, 360));
  throw e;
} finally {
  await browser.close();
}
