import { useState } from "react";
import { tr, boardLocale } from "./boardMessages";
import { Button } from "./Button";

const preference = "muse.board.guide.dismissed";

export function GettingStarted({ empty, visit }: { empty: boolean; visit: (page: string) => void }) {
  const [open, setOpen] = useState(() => {
    try { return empty && !localStorage.getItem(preference); }
    catch { return empty; }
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
        <li>{en ? "Add a Muse account and sign in. Check its status before sending work." : "添加并登录 Muse 账号，确认状态可用后再派单。"}</li>
        <li>{en ? "Create an employee and link the account. Send a short task, then check Task history for replies and approvals." : "创建员工并绑定账号，试发一条任务，到任务记录查看回复和审批。"}</li>
        <li>{en ? "Use Studio for images and videos. Check credits before starting and find saved files in the Asset library." : "用创作台生成图片和视频，开始前确认额度，完成后到素材库查看原件。"}</li>
      </ol>
      <div>{["员工", "任务记录", "创作台", "素材库", "外部接入"].map(page =>
        <Button key={page} onClick={() => visit(page)}>{(en ? "Open " : "打开") + tr(page)}</Button>)}
      </div>
    </section>}
  </div>;
}
