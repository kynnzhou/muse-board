import { useState } from "react";
import { tr, boardLocale } from "./boardMessages";
import { Button } from "./Button";

const preference = "muse.board.guide.dismissed";

export function GettingStarted({ firstUse, empty, signedIn, add, login, create, visit }: {
  firstUse: boolean; empty: boolean; signedIn: boolean;
  add(): void; login(): void; create(): void; visit(page: string): void;
}) {
  const [open, setOpen] = useState(() => {
    try { return firstUse && !localStorage.getItem(preference); }
    catch { return firstUse; }
  });
  const en = boardLocale() === "en";
  const label = en ? "Getting started" : "新手引导";
  function toggle() {
    if (open) {
      try { localStorage.setItem(preference, "1"); } catch { /* Storage is optional. */ }
    }
    setOpen(!open);
  }
  return <div className="mb-guide">
    <button type="button" aria-expanded={open} onClick={toggle}>
      {open ? (en ? "Hide guide" : "收起引导") : label}
    </button>
    {open && <section aria-label={label}>
      <strong>{label}</strong>
      <ol>
        {!signedIn && <li>{en ? "Add a Muse account and sign in." : "添加并登录 Muse 账号。"}
          <Button variant="primary" onClick={empty ? add : login}>{tr(empty ? "添加 Muse 账号" : "去登录")}</Button>
        </li>}
        <li>{en ? "Send a task directly to a signed-in account." : "直接给已登录账号派单。"}
          {signedIn && <Button variant="primary" onClick={create}>{tr("新建任务")}</Button>}
        </li>
        <li>{en ? "Optional: create an employee and link an account to assign work by role." : "可选：创建员工并绑定账号，按角色派单。"}
          {signedIn && <Button onClick={() => visit("员工")}>{en ? "Open Employees" : "打开员工"}</Button>}
        </li>
        <li>{en ? "Use Studio for images and videos. Check credits before starting and find saved files in the Asset library." : "用创作台生成图片和视频，开始前确认额度，完成后到素材库查看原件。"}</li>
      </ol>
      <div>{["任务记录", "创作台", "素材库", "外部接入"].map(page =>
        <Button key={page} onClick={() => visit(page)}>{(en ? "Open " : "打开") + tr(page)}</Button>)}
      </div>
    </section>}
  </div>;
}
