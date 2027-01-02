import { useState } from "react";
import defaults from "../muse-approval-keywords.json";
import type { AccountRecord } from "../types";
import { Button } from "./Button";
import { text } from "./productionLanguage";

export type ApprovalMode = "full" | "precise";
export type SaveApprovalRules = (id: string, mode: ApprovalMode, keywords: string[]) => Promise<void>;
export const approvalEnabled = (policy?: AccountRecord["museAutoApproval"]) =>
  Boolean(policy && (policy.mode === "full" || policy.simple || policy.browser || policy.web || policy.receive));

export function ApprovalRules({ id, policy, save, disabled }: {
  id: string; policy?: AccountRecord["museAutoApproval"]; save: SaveApprovalRules; disabled?: boolean;
}) {
  const persistedMode = policy?.mode ?? "precise";
  const persistedKeywords = (policy?.keywords ?? defaults).join("\n");
  const [mode, setMode] = useState<ApprovalMode>(persistedMode);
  const [keywords, setKeywords] = useState(persistedKeywords);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmFull, setConfirmFull] = useState(false);
  const dirty = mode !== persistedMode || keywords !== persistedKeywords;
  async function persist(confirmed = false, nextMode = mode) {
    if (nextMode === "full" && persistedMode !== "full" && !confirmed) { setConfirmFull(true); return; }
    const words = [...new Set(keywords.split(/\r?\n/).map(word => word.trim()).filter(Boolean))];
    if (words.length > 128 || words.some(word => [...word].length > 128)) {
      setError(text("最多 128 个拦截词，每个词最多 128 个字符。", "Use at most 128 keywords, each up to 128 characters."));
      return;
    }
    setSaving(true); setError(""); setNotice("");
    try {
      await save(id, nextMode, words);
      setMode(nextMode);
      setKeywords(words.join("\n")); setConfirmFull(false);
      setNotice(text("规则已保存并同步到此账号网页", "Rules saved and synced to this account page"));
    } catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  }
  return <section className="mb-approval-rules" aria-label={text("审批模式与拦截词", "Approval mode and keywords")}>
    <div className="mb-approval-modes" role="radiogroup" aria-label={text("审批模式", "Approval mode")}>
    {(["full", "precise"] as const).map(value => <label key={value} className={persistedMode === value ? "selected" : ""}>
        <input type="radio" name={"approval-mode-" + id} value={value} checked={persistedMode === value} disabled={disabled || saving}
          onChange={() => {
            setNotice("");
            if (value === "full") setConfirmFull(true);
            else { setConfirmFull(false); void persist(true, value); }
          }} />
        <strong>{value === "full" ? text("全量审批", "Full approval") : text("精准审批", "Keyword approval")}</strong>
        <small>{value === "full" ? text("所有待审类型自动确认，不受分项限制", "Approve every pending request type, independent of per-type rules") : text("命中自定义拦截词后停下", "Pause when a configured keyword matches")}</small>
      </label>)}
    </div>
    {persistedMode === "full" ? <p className="mb-approval-warning">{text("全量审批已开启。所有待审批类型均自动确认，包括上传、多文件、付款、删除和永久授权。不检查关键词，不受分项开关限制。排除拒绝按钮、聊天和历史，避免重复点击。", "Full approval is enabled for every pending request type, including uploads, multiple files, payments, deletion and permanent grants. Keywords and per-type switches do not restrict it. Rejection actions, chat, history and duplicate clicks are excluded.")}</p> : <label className="mb-approval-keywords">
      <span>{text("拦截关键词", "Blocking keywords")}</span>
      <textarea rows={7} maxLength={16640} value={keywords} disabled={disabled || saving}
        onChange={event => { setKeywords(event.target.value); setNotice(""); }}
        aria-label={text("拦截关键词，每行一个", "Blocking keywords, one per line")} />
      <small>{text("每行一个，按字面匹配，不使用正则。可增删或清空，保存后生效。", "One literal keyword per line. Add, remove or clear keywords, then save.")}</small>
      <small>{text("任务说明、停止条件和按钮中出现配置词都会拦截，不作语义豁免。若不希望拦截，可删除该词或选择全量审批。", "Configured words match task text, stop conditions and controls without semantic exceptions. Remove a word or choose full approval to allow it.")}</small>
      <Button variant="link" aria-label={text("恢复推荐词", "Restore suggested keywords")} disabled={disabled || saving} onClick={() => setKeywords(defaults.join("\n"))}>{text("恢复推荐词", "Restore suggested keywords")}</Button>
    </label>}
    {confirmFull && <div className="mb-approval-warning" role="alert">
      <p>{text("全量审批会关闭此账号的关键词拦截，并持续处理后续请求。请确认任务来源可信。", "Full approval disables keyword blocking for this account and continues handling future requests. Confirm that you trust the task source.")}</p>
      <Button disabled={saving} onClick={() => void persist(true, "full")}>{text("确认开启全量审批", "Enable full approval")}</Button>
      <Button disabled={saving} onClick={() => setConfirmFull(false)}>{text("取消", "Cancel")}</Button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {notice && <small role="status">{notice}</small>}
    {persistedMode !== "full" && <Button variant="outline" disabled={disabled || saving || !dirty || confirmFull} onClick={() => void persist()}>
      {saving ? text("保存中…", "Saving…") : text("保存审批规则", "Save approval rules")}
    </Button>}
  </section>;
}
