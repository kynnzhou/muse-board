import assert from "node:assert/strict";

// Simulate another editor changing the test account while its preview is open.
async function changeSkill(page, body) {
  await page.evaluate(async body => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("muse-board-library", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("members", "readwrite");
    const store = tx.objectStore("members");
    const req = store.get("row-3");
    req.onsuccess = () => {
      const lib = req.result;
      const skill = lib.items.find(d => d.kind === "skill" && d.name === "临时校对");
      if (body) skill.versions.push({ body, at: Date.now(), reason: "test" });
      else lib.items = lib.items.filter(d => d !== skill);
      lib.revision++;
      store.put(lib, "row-3");
    };
    db.close();
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }, body);
}

export async function testAssignments({
  page,
  click,
  member,
  group,
  dialog,
  shots,
}) {
  await page.waitForFunction(
    () => window.listeners["notification-open-target"],
  );
  const create = async (kind, name, text) => {
    await click("新建" + kind);
    await dialog.locator("input").first().fill(name);
    await dialog.locator("textarea").fill(text);
    await click("保存版本");
    await dialog.waitFor({ state: "hidden" });
  };
  await member(1);
  await create("技能", "公众号写作", "仅文章号的编辑规则");
  await click("派发设置");
  await dialog.locator("input").fill("专栏，随笔");
  await click("保存设置");
  await dialog.waitFor({ state: "hidden" });
  await member(3);
  await page.locator(".team-doc").waitFor();
  await create("技能", "临时校对", "校对初稿");
  await group("岗位档案");
  await create("档案", "视频导演", "逐镜检查情绪，交付抽帧。");
  await page.reload();
  await click("新建任务");
  const input = page.locator(".mb-fields textarea");
  await input.nth(1).fill("写一篇新年专栏");
  await input.nth(3).fill("做一条喜庆的短视频，最后一镜要笑脸。");
  await click("核对任务 (2)");
  const parts = page.locator(".mb-fields section");
  const article = parts.first(),
    video = parts.last();
  await video.locator(".mb-choices").waitFor();
  await article.locator(".mb-choices").waitFor();
  assert.equal(await article.locator("input:checked").count(), 1);
  assert.equal(await video.locator("input:checked").count(), 4);
  await page.evaluate(() => {
    window.actions = [];
  });
  const interrupted = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
  await Promise.all([
    interrupted,
    page.evaluate(() =>
      window.listeners["notification-open-target"]({
        payload: {
          kind: "muse-web-review",
          providerId: "muse",
          accountUuid: "row-2",
        },
      }),
    ),
  ]);
  assert.deepEqual(await page.evaluate(() => window.actions), []);
  assert.equal(await page.locator(".mb-dialog .mb-assignment").count(), 2);
  assert.equal(await video.locator("input:checked").count(), 4);
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  await page.waitForTimeout(300);
  await page.screenshot({ path: shots + "/assignment.png" });
  await video.locator("input:checked").last().uncheck();
  const manual = video.locator("label").filter({ hasText: "临时校对" }).locator("input");
  await manual.check();
  await video.locator("summary").click();
  await changeSkill(page, "校对新版");
  await click("确认派发");
  await page.getByRole("alert").filter({ hasText: "请重新核对" }).waitFor();
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  assert.match(await video.locator("pre").textContent(), /临时校对 v2\n校对新版/);
  assert.equal(await article.locator("input:checked").count(), 1);
  await manual.uncheck();
  const expected = await video.locator("pre").textContent();
  assert.ok(expected.includes("逐镜检查情绪"));
  assert.equal(expected.match(/## 专业技能 ·/g).length, 2);
  assert.doesNotMatch(expected, /仅文章号/);
  await click("确认派发");
  await page.waitForFunction(() => window.calls.length === 2);
  const calls = await page.evaluate(() => window.calls);
  assert.equal(calls[0].uuid, "row-1");
  assert.match(calls[0].content, /仅文章号/);
  assert.doesNotMatch(calls[0].content, /逐镜检查情绪/);
  assert.equal(calls[1].uuid, "row-3");
  assert.equal(calls[1].content, expected);
  await page.reload();
  await page.locator(".mb-row").nth(3).click();
  const task = page.locator(".mb-composer textarea");
  await task.fill("视频".repeat(29998));
  await click("核对当前任务");
  await page.locator(".mb-assignment [role=alert]").waitFor();
  assert.equal(
    await page.getByRole("button", { name: "确认派发" }).isDisabled(),
    true,
  );
  await click("全部取消");
  assert.equal(
    await page.getByRole("button", { name: "确认派发" }).isEnabled(),
    true,
  );
  await click("返回修改");
  const draftWithMarkers =
    "请保留这段原文：\n\n【Muse Board · 本次任务参考资料】\n用户自带的参考资料\n【参考资料结束】\n做成短视频";
  await task.fill(draftWithMarkers);
  await click("暂停派发");
  await click("核对当前任务");
  await click("全部取消");
  await manual.check();
  await click("确认派发");
  await click("撤回");
  assert.equal(await task.inputValue(), draftWithMarkers);
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  const checkRetry = async () => {
    await click("核对当前任务");
    await manual.waitFor();
    assert.equal(await manual.isChecked(), true);
    assert.equal(await video.locator("input:checked").count(), 1);
  };
  await click("继续派发");
  await page.evaluate(() => {
    const raw = window.__TAURI_INTERNALS__.invoke;
    window.__rawInvoke = raw;
    window.__sendAttempts = 0;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === "send_direct_message") {
        window.__sendAttempts++;
        return Promise.reject("模拟发送失败");
      }
      return raw(cmd, args);
    };
  });
  await checkRetry();
  await click("确认派发");
  // The draft already exists while asynchronous material verification is pending.
  // Observe the send attempt before checking that failure restored the draft.
  await page.waitForFunction(() => window.__sendAttempts === 1);
  await page.waitForFunction(
    (draft) =>
      document.querySelector(".mb-composer textarea")?.value === draft,
    draftWithMarkers,
  );
  assert.equal(await page.evaluate(() => window.__sendAttempts), 1);
  await checkRetry();
  await page.evaluate(async () => {
    const state = await window.__rawInvoke("get_manager_state");
    state.stateVersion++;
    state.cueDirectChats = [{
      accountUuid: "row-3", providerId: "muse", activeTopicId: "another", messages: [],
    }];
    window.listeners["manager-state-changed"]({ payload: state });
  });
  await page.getByText("账号或对话已变化，请返回检查。").waitFor();
  assert.equal(await page.getByRole("button", { name: "确认派发" }).isDisabled(), true);
  await click("返回修改");
  await click("核对当前任务");
  await manual.waitFor();
  assert.equal(await manual.isChecked(), false);
  assert.equal(await video.locator("input:checked").count(), 4);
  await click("全部取消");
  await manual.check();
  await click("确认派发");
  await page.waitForFunction(() => window.__sendAttempts === 2);
  await checkRetry();
  await click("返回修改");
  await task.fill("新任务");
  await task.fill(draftWithMarkers);
  await click("核对当前任务");
  await manual.waitFor();
  assert.equal(await manual.isChecked(), false);
  assert.equal(await video.locator("input:checked").count(), 4);
  // Hold the verification read until after the dialog has closed.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, ...args) => {
      if (name !== "muse-board-library") return open(name, ...args);
      indexedDB.open = open;
      const pending = {};
      window.releaseRead = () => {
        const req = open(name, ...args);
        req.onsuccess = () => {
          pending.result = req.result;
          pending.onsuccess();
        };
      };
      return pending;
    };
  });
  await click("确认派发");
  await page.waitForFunction(() => !!window.releaseRead);
  assert.equal(await manual.isDisabled(), true);
  await click("返回修改");
  await page.evaluate(() => window.releaseRead());
  await click("核对当前任务");
  await manual.waitFor();
  await click("全部取消");
  await manual.check();
  await changeSkill(page, null);
  await click("确认派发");
  await page.getByRole("alert").filter({ hasText: "请重新核对" }).waitFor();
  assert.equal(await manual.count(), 0);
  assert.equal(await video.locator("input:checked").count(), 0);
  assert.equal(await page.evaluate(() => window.__sendAttempts), 2);
  await click("确认派发");
  await page.waitForFunction(() => window.__sendAttempts === 3);
  await click("核对当前任务");
  await video.locator(".mb-choices").waitFor();
  assert.equal(await video.locator("input:checked").count(), 0);
  await click("返回修改");
  await task.fill("制作新视频");
  await click("核对当前任务");
  await video.locator("input:checked").first().waitFor();
  await page.evaluate(() => {
    window.__TAURI_INTERNALS__.invoke = window.__rawInvoke;
  });
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, ...args) => {
      if (name === "muse-board-library") throw Error("storage unavailable");
      return open(name, ...args);
    };
  });
  await click("确认派发");
  await page.locator(".mb-assignment[role=alert]").waitFor();
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  await click("返回修改");
  await click("核对当前任务");
  await page.locator(".mb-assignment[role=alert]").waitFor();
  const confirm = page.getByRole("button", { name: "确认派发" });
  assert.equal(await confirm.isDisabled(), true);
  await click("仅发送任务");
  assert.equal(await confirm.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  await click("返回修改");
  await page.waitForSelector(".mb-dialog", { state: "detached" });
  await page.evaluate(() => {
    window.actions = [];
  });
  await page.evaluate(() =>
    window.listeners["notification-open-target"]({
      payload: {
        kind: "muse-web-review",
        providerId: "muse",
        accountUuid: "row-2",
      },
    }),
  );
  await page.waitForFunction(
    () =>
      window.actions.some(
        (action) =>
          action?.cmd === "switch_account" && action.args?.uuid === "row-2",
      ),
  );
  console.log("Assignment review, isolation, size limit, recall and storage failure passed");
}
