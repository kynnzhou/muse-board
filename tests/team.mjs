import { testAssignments } from "./assignment-ui.mjs";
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
  const member = (id) =>
    page.getByLabel("选择团队成员").selectOption("row-" + id);
  const dialog = page.locator(".team-dialog");
  const check = (name) =>
    page.getByText(name, { exact: true }).first().waitFor();
  const dismiss = () => click("关闭资料窗口");
  const group = (label) =>
    page.locator(".team-tabs button").filter({ hasText: label }).click();
  await click("团队中心");
  await member(3);
  const paths =
    process.env.TEAM_FILES?.split("|") ||
    ["camera-video", "cinematic-direction", "video-planning"].map((name) => ({
      name: name + ".md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# " + name + "\n\nA test brief."),
    }));
  await page.locator(".mb-team input[type=file]").setInputFiles(paths);
  await click("导入本机 (3)");
  await page.locator(".team-doc").waitFor();
  await page.waitForTimeout(3250);
  await page.screenshot({ path: shots + "/team.png" });
  await click("编辑");
  await dialog.locator("textarea").fill("Revision two");
  await click("保存版本");
  await check("Revision two");
  await click("版本记录");
  await click("恢复为新版本");
  await page.locator(".team-line small").filter({ hasText: "v3" }).waitFor();
  await click("分配");
  await click("确认分配");
  await dialog.waitFor({ state: "hidden" });
  await member(0);
  await page.locator(".team-doc").waitFor();
  assert.equal(await page.locator(".team-index button").count(), 1);
  await group("专题记忆");
  await click("新建记忆");
  await dialog.locator("input").first().fill("画面偏好");
  await dialog.locator("textarea").fill("自然光");
  await click("保存版本");
  await check("自然光");
  await group("经验复盘");
  await click("新建复盘");
  await dialog.locator("input").first().fill("剪辑");
  await dialog.locator("textarea").fill("漏查情绪");
  await click("保存版本");
  await check("漏查情绪");
  await click("提炼规则");
  await dialog.locator("textarea").fill("逐镜核对情绪");
  await click("追加为本机新版本");
  await page
    .locator(".team-doc pre")
    .filter({ hasText: "逐镜核对情绪" })
    .waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.reload();
  await board();
  await click("团队中心");
  await group("专题记忆");
  await page
    .locator(".team-doc pre")
    .filter({ hasText: "逐镜核对情绪" })
    .waitFor();
  await page.evaluate(() => {
    const raw = window.__TAURI_INTERNALS__.invoke;
    let answer = null,
      version = 300,
      file = "旧版";
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "send_direct_message") {
        window.calls.push(args);
        const id = args.content.match(/"id":"([a-f0-9]+)"/)[1];
        let payload;
        if (args.content.includes('"names"'))
          payload = { id, names: window.testNames || ["画面偏好"] };
        else if (args.content.includes('"saved"')) {
          file = JSON.parse(args.content.split("数据如下\n")[1]).body;
          payload = { id, saved: true };
        } else {
          const skill = args.content.match(/custom-skills\/([^/]+)\/SKILL/);
          payload = {
            id: skill && skill[1] === window.failName ? "wrong" : id,
            body: skill
              ? "# " + skill[1] + "\n" + "示例正文".repeat(400)
              : file,
          };
        }
        answer = await raw("get_manager_state");
        answer.stateVersion = ++version;
        answer.cueDirectChats = [
          {
            providerId: "muse",
            accountUuid: args.uuid,
            messages: [
              { role: "user", content: args.content, id: "u" + version },
              {
                role: "assistant",
                id: "r" + version,
                status: "done",
                content: JSON.stringify(payload),
              },
            ],
          },
        ];
        return answer;
      }
      if ((cmd === "get_manager_state" || cmd === "get_board_state") && answer) return answer;
      return raw(cmd, args);
    };
  });
  await click("从 Muse 读取");
  await click("确认发送只读请求");
  await dialog.getByRole("button", { name: "画面偏好" }).click();
  await click("确认发送只读请求");
  await click("预览写回");
  assert.equal(await page.evaluate(() => window.calls.length), 2);
  await click("确认请求写入");
  await click("回读核对");
  await click("确认发送回读请求");
  await dialog.locator(".team-good").waitFor();
  await dismiss();
  assert.equal(await page.evaluate(() => window.calls.length), 4);
  await click("深色模式");
  await page.setViewportSize({ width: 760, height: 630 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: shots + "/team-dark.png" });
  await click("删除本机资料");
  await click("确认删除");
  await check("还没有专题记忆");
  await group("专业技能");
  await page.evaluate(() => {
    window.testNames = [
      "导演",
      "摄影",
      "剪辑",
      "编剧",
      "美术",
      "分镜",
      "声音",
      "灯光",
      "特效",
    ];
  });
  await click("从 Muse 读取");
  await click("确认发送只读请求");
  await click("导演");
  await click("确认发送只读请求");
  await dialog.getByRole("button", { name: "保存到本机" }).waitFor();
  await dialog.screenshot({ path: shots + "/single.png" });
  await dismiss();
  await click("保存到本机");
  await page.locator(".team-line h2").filter({ hasText: "导演" }).waitFor();
  await click("从 Muse 读取");
  await click("确认发送只读请求");
  await click("摄影");
  await click("确认发送只读请求");
  await click("保存到本机");
  await page.locator(".team-line h2").filter({ hasText: "摄影" }).waitFor();
  await click("从 Muse 读取");
  await click("确认发送只读请求");
  await click("全选");
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.waitForTimeout(300);
  await dialog.screenshot({ path: shots + "/directory.png" });
  await click("读取并保存到本机");
  await dialog
    .locator(".team-good")
    .filter({ hasText: "已保存 7 份到本机，2 份与本机一致" })
    .waitFor({ timeout: 12000 });
  assert.equal(await dialog.getByText("本机 v1", { exact: true }).count(), 9);
  await dismiss();
  await page.evaluate(() => {
    window.testNames = ["新文件", "错误文件", "不应请求"];
    window.failName = "错误文件";
  });
  await click("从 Muse 读取");
  await click("确认发送只读请求");
  await click("全选");
  await click("读取并保存到本机");
  await dialog
    .locator("[role=alert]")
    .filter({ hasText: "错误文件 未保存" })
    .waitFor();
  assert.equal(
    await page.evaluate(() =>
      window.calls.some((c) => c.content.includes("/不应请求/")),
    ),
    false,
  );
  await dismiss();
  await page.reload();
  await board();
  await click("团队中心");
  await check("新文件");
  assert.equal(await page.locator(".team-index button").count(), 11);
  await member(1);
  await check("还没有专业技能");
  await testAssignments({ page, click, member, group, dialog, shots });
  assert.deepEqual(errors, []);
  console.log("Team library and simulated sync passed");
} catch (e) {
  console.error(
    await page
      .locator(".mb-panel")
      .innerText()
      .catch(() => ""),
  );
  throw e;
} finally {
  await browser.close();
}
