import { text } from "./productionLanguage";
import { reconcileSelection, selectTask } from "./taskSelection";
import { boardError, boardLocale, tr } from "./boardMessages";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUpRight, Paperclip, RefreshCw, RotateCcw, Search, Send, Trash2 } from "lucide-react";
import { Button } from "./Button";
import "./task-center.css";
import "./schedule.css";

type Reply = {
  sender_name?: string;
  content?: string;
  status?: string;
  error?: string;
  media?: { name?: string; kind: string; local_path?: string }[];
};
type Drafts = Map<string, { record?: string; task_reply?: string }>;

type Task = {
  id: string;
  code: string;
  prompt: string;
  status: string;
  kind: string;
  accountId?: string;
  employeeId?: string;
  employeeName?: string;
  createdAt: number;
  topicId?: string;
  groupId?: string;
  project?: string;
  batchId?: string;
  parentId?: string;
  sendPath?: string;
  failureStage?: string;
  manualResult?: boolean;
  hasUploads?: boolean;
  downloadPending?: unknown[];
  studioProtocol?: boolean;
  isolated?: boolean;
  approval?: {approvalId: string; summary: string; options: { label: string; decision: string }[]};
  choices?: string[];
  turns?: {messageId: string; text: string; followup: string}[];
  result?: Reply & {
    archiveWarning?: string;
    replies?: Reply[];
  };
};

const statuses: Record<string, string> = {
  queued: "排队中", waiting_account: "等待账号",
  submitted: "已提交", running: "进行中", waiting_approval: "待审批",
  needs_review: "待核对", done: "已完成", failed: "失败", cancelled: "已取消",
};
const kinds: Record<string, string> = {
  chat: "聊天",
  direct: "单聊", group: "群聊", employee: "员工任务", image: "图片", video: "视频", isolated: "独立话题",
};
const active = (t: Task) => ["submitted", "running", "waiting_approval"].includes(t.status);
const finished = (t: Task) => ["done", "failed", "cancelled"].includes(t.status);
const owner = (t: Task) => t.employeeName || t.employeeId || t.groupId || t.accountId || tr(kinds[t.kind] ?? t.kind);
const dateOptions = { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" } as const;
const dates = { en: new Intl.DateTimeFormat("en", dateOptions), "zh-CN": new Intl.DateTimeFormat("zh-CN", dateOptions) };
const newest = (a: Task, b: Task) => b.createdAt - a.createdAt;

type Action = "task_cancel" | "task_reply" | "task_rerun" | "task_remove" | "task_resolve" | "record" | "resend" | "studio_redownload" | "studio_cancel" | "task_isolated_approve";
type Run = (action: Action, value?: string) => void;
function workspace<T>(action: string, args: object) {
  return invoke<T>("board_workspace", { action, args });
}

function Status({ task }: { task: Task }) {
  return <span className="tc-status" data-status={task.status}>{tr(statuses[task.status] ?? task.status)}</span>;
}

const replyStates: Record<string, string> = { error: "failed", sending: "running", streaming: "running" };
function ReplyResult({ reply }: { reply: Reply }) {
  const state = reply.status && (replyStates[reply.status] ?? reply.status);
  return <li>
    <div className="tc-line"><b>{reply.sender_name || tr("任务结果")}</b>
      {state && <span className="tc-status" data-status={state}>{tr(state === "needs_auth" ? "需重新授权" : statuses[state] ?? state)}</span>}
    </div>
    {reply.content && <p>{reply.content}</p>}
    {!!reply.media?.length && <b>{tr("附件 ·")} {reply.media.length}</b>}
    {reply.media?.map((file, i) => <div className="tc-file" key={i}>
      <Paperclip /><div>{file.name || file.kind}{file.local_path && <p>{file.local_path}</p>}</div>
    </div>)}
    {reply.error && <div className="tc-error"><b>{tr("错误信息")}</b><p>{boardError(reply.error)}</p></div>}
  </li>;
}

function TaskActions({ task, disabled, run, drafts }: { task: Task; disabled: boolean; run: Run; drafts: Drafts }) {
  const purpose = task.status === "needs_review" ? "record" : "task_reply";
  const [message, updateMessage] = useState(() => drafts.get(task.id)?.[purpose] ?? "");
  function setMessage(value: string) {
    drafts.set(task.id, { ...drafts.get(task.id), [purpose]: value });
    updateMessage(value);
  }
  const [removing, setRemoving] = useState(false);
  const [resending, setResending] = useState(false);
  const direct = task.kind === "direct" || task.kind === "employee";
  if (task.status === "needs_review" && task.downloadPending?.length) return (
    <div className="tc-review"><p>{tr("原件尚未下载。仅补下载缺失文件，不会重新生成。")}</p>
      <Button disabled={disabled} onClick={() => run("studio_redownload")}>{tr("仅重试下载")}</Button></div>
  );
  if (task.status === "needs_review") return (
    <div className="tc-review">
      <p>{tr("发送结果未知。请先核对原会话，确认结果后才能重新派发。")}</p>
      {(direct || task.kind === "chat" || task.isolated) && <textarea aria-label={tr("补录任务结果")} placeholder={tr("粘贴原会话中的文字结果…")}
        rows={3} maxLength={60000} readOnly={disabled} value={message} onChange={e => setMessage(e.target.value)} />}
      <div className="tc-line">
        {message.trim() ? <Button disabled={disabled} onClick={() => run("record", message.trim())}>{tr("补录并完成")}</Button> : <>
          <Button disabled={disabled} onClick={() => run("task_resolve", "done")}>{tr("标记为已完成")}</Button>
          <Button disabled={disabled} onClick={() => run("task_resolve", "failed")}>{tr("标记为失败")}</Button>
          {direct && !task.hasUploads && !resending && <Button disabled={disabled} onClick={() => setResending(true)}>{tr("核对后重发")}</Button>}
          {resending && <>
            <small>{tr("原任务将标记失败。若已收到任务，重发会重复执行并可能消耗额度。")}</small>
            <Button disabled={disabled} onClick={() => setResending(false)}>{tr("返回")}</Button>
            <Button disabled={disabled} onClick={() => run("resend")}>{tr("已核对，确认重发")}</Button>
          </>}
        </>}
      </div>
    </div>
  );
  if (task.isolated && active(task)) return (
    <div className="tc-line tc-options">
      {task.status === "waiting_approval" && task.approval ? <>
        <p>{task.approval.summary}</p>
        {task.approval.options.filter(o => !/always/i.test(o.decision)).map(o => (
          <Button key={o.decision} disabled={disabled} onClick={() => run("task_isolated_approve", o.decision)}>{tr(o.label)}</Button>
        ))}
      </> : <small>{tr("正在跟踪独立话题…")}</small>}
    </div>
  );
  if (active(task)) return (
    <div className="tc-line">
      <small>{task.status === "waiting_approval" ? (task.studioProtocol ? tr("请在创作台审批。") : tr("请在原会话中审批。")) : tr("正在跟踪任务进度…")}</small>
      {task.kind !== "group" && <Button disabled={disabled} onClick={() => run(task.studioProtocol ? "studio_cancel" : "task_cancel")}>{tr("取消任务")}</Button>}
    </div>
  );
  if (!finished(task)) return null;
  if (removing) return (
    <div className="tc-line">
      <span>{tr("确认移除此任务记录？")}</span>
      <Button disabled={disabled} onClick={() => setRemoving(false)}>{tr("保留记录")}</Button>
      <Button disabled={disabled} onClick={() => run("task_remove")}>{tr("确认移除")}</Button>
    </div>
  );
  return (
    <>
      {direct && task.status === "done" && (
        <>
          {!!task.choices?.length && <div className="tc-line tc-options" aria-label={tr("回复选项")}>
            {task.choices.map((choice, i) => (
              <Button key={i} disabled={disabled} aria-pressed={message === choice}
                onClick={() => setMessage(choice)}>{i + 1}. {choice}</Button>
            ))}
          </div>}
          <textarea aria-label={tr("追问内容")} placeholder={tr("在原会话中追问…")} rows={2} maxLength={60000} readOnly={disabled}
            value={message} onChange={e => setMessage(e.target.value)} />
        </>
      )}
      <div className="tc-line">
        <Button variant="icon" aria-label={tr("移除记录")} disabled={disabled} onClick={() => setRemoving(true)}><Trash2 /></Button>
        {direct && (task.hasUploads ? <small>{tr("重发前请在原会话重新核对附件。")}</small> :
          <Button disabled={disabled} onClick={() => run("task_rerun")}><RotateCcw />{task.failureStage === "before_submit" ? tr("重试未提交任务") : tr("重跑")}</Button>)}
        {direct && task.status === "done" && <Button variant="primary" disabled={disabled || !message.trim()}
          onClick={() => run("task_reply", message.trim())}><Send />{tr("发送追问")}</Button>}
      </div>
    </>
  );
}

function TaskDetail({ task, tasks, byId, disabled, run, open, drafts }: {
  drafts: Drafts;
  task: Task; tasks: Task[]; byId: Map<string, Task>; disabled: boolean; run: Run; open: (id: string) => void;
}) {
  const result = task.result;
  // Follow explicit links only. An account can have many unrelated conversations.
  const parents: Task[] = [];
  let parent = task.parentId && byId.get(task.parentId);
  const seen = new Set([task.id]);
  while (parent && !seen.has(parent.id)) {
    parents.push(parent);
    seen.add(parent.id);
    parent = parent.parentId && byId.get(parent.parentId);
  }
  const children = tasks.filter(t => t.parentId === task.id).reverse();
  const unresolved = children.find(t => t.status === "needs_review");
  const related = (t: Task) => (
    <li key={t.id}>
      <button className="tc-related" onClick={() => open(t.id)} disabled={disabled}>
        <small>{t.parentId === task.id ? tr("后续") : tr("来源")} · {dates[boardLocale()].format(t.createdAt)}</small>
        <Status task={t} /><span>{t.prompt} · {t.code}</span><ArrowUpRight />
      </button>
    </li>
  );
  return (
    <article className="tc-detail" aria-label={tr("任务详情")}>
      <header>
        <div className="tc-line"><h2>{owner(task)}</h2><Status task={task} /></div>
        <small>{tr(kinds[task.kind] ?? task.kind)} · {task.code}</small>
        <div className="tc-line tc-meta">
          {task.project && <span>{tr("项目")} {task.project}</span>}
          {task.batchId && <span>{tr("批次")} {task.batchId}</span>}
          {task.accountId && <span>{tr("账号")} {task.accountId}</span>}
          {task.topicId && <span>{tr("话题")} {task.topicId}</span>}
          {task.sendPath === "protocol" && <span>{tr("协议发送 · 不自动切换网页")}</span>}
          {task.failureStage === "before_submit" && <span>{tr("提交前失败")}</span>}
          {task.manualResult && <span>{tr("人工补录")}</span>}
          {task.groupId && <span>{tr("群聊")} {task.groupId}</span>}
        </div>
      </header>
      <ol className="tc-timeline" aria-label={tr("任务时间线")}>
        {parents.reverse().map(related)}
        {task.parentId && !parents.length && <li>{tr("来源任务")} {task.parentId}</li>}
        <li><div className="tc-line"><b>{tr("任务内容")}</b><small>{new Date(task.createdAt).toLocaleString(boardLocale())}</small></div>
          <p>{task.prompt}</p></li>
        {task.turns?.map(turn => <li key={turn.messageId}><p>{turn.text}</p><small>{tr("自动跟进 ·")} {turn.followup}</small></li>)}
        {result?.archiveWarning && <li className="tc-error">{boardError(result.archiveWarning)}</li>}
        {result && (result.content || result.error || result.media?.length || result.status) ? <ReplyResult reply={result} /> : null}
        {result?.replies?.map((reply, i) => <ReplyResult key={i} reply={reply} />)}
        {children.map(related)}
      </ol>
      <footer>
        {finished(task) && unresolved ? (
          <div className="tc-line tc-review">
            <span>{tr("后续任务的发送结果未知，请先核对。")}</span>
            <Button disabled={disabled} onClick={() => open(unresolved.id)}>{tr("查看待核对任务")}</Button>
          </div>
        ) : <TaskActions key={JSON.stringify([task.status, task.approval?.approvalId])} task={task} disabled={disabled} run={run} drafts={drafts} />}
      </footer>
    </article>
  );
}

export function TaskCenter({ initialId = "", back }: { initialId?: string; back?: React.ReactNode } = {}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [query, search] = useState("");
  const [project, setProject] = useState("");
  const [person, setPerson] = useState("");
  const [day, setDay] = useState("");
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [loading, setLoading] = useState(true);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<{ code: string; message: string }>();
  const [readError, setReadError] = useState<{ message: string }>();
  const pending = useRef(false);
  const [drafts] = useState<Drafts>(() => new Map());
  const retry = useRef<{ key: string; requestId: string } | null>(null);

  function open(id: string) {
    search("");
    setProject(""); setPerson(""); setDay("");
    setStatus("");
    setKind("");
    if (id || !selection.changed) select(id);
  }

  async function refresh() {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    try {
      const next = (await workspace<Task[]>("task_list", {})).sort(newest);
      const ids = new Set(next.map(t => t.id));
      for (const id of drafts.keys()) if (!ids.has(id)) drafts.delete(id);
      setTasks(next);
      setReadError(undefined);
    } catch (e) {
      setReadError({ message: String(e) });
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (readError || !tasks.some(active)) return;
    const poll = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [tasks, readError]);

  const term = query.trim().toLowerCase();
  const byId = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks]);
  const visible = useMemo(() => tasks.filter(t =>
    (!project || t.project === project) && (!person || owner(t) === person) &&
    (!day || new Date(t.createdAt - new Date(t.createdAt).getTimezoneOffset()*60000).toISOString().slice(0,10) === day) &&
    (!status || t.status === status) && (!kind || t.kind === kind) &&
    (!term || [t.code, t.id, t.prompt, t.employeeName, t.employeeId, t.accountId,
      t.project, t.batchId, t.topicId, t.groupId, t.result?.content, t.result?.error,
      ...(t.result?.replies?.map(r => r.content) ?? [])]
      .some(value => value?.toLowerCase().includes(term))),
  ), [tasks, project, person, day, status, kind, term]);
  const filters = JSON.stringify([project, person, day, status, kind, term]);
  const [selection, setSelection] = useState(() => selectTask(initialId, filters));
  function select(id: string) {
    const row = byId.get(id);
    setSelection({ ...selectTask(id, filters), approvalId: row?.status === "waiting_approval" ? row.approval?.approvalId : undefined });
  }
  const next = loading || readError ? selection : reconcileSelection(selection, filters, visible);
  if (next !== selection) setSelection(next);
  const { pinned, changed } = next;
  const position = visible.findIndex(t => t.id === pinned);
  const stale = changed && byId.get(pinned);
  const missing = !!pinned && !byId.has(pinned);
  const index = Math.max(0, position);
  const current = changed ? undefined : visible[position];
  // Derive the page from the selected ID so a linked task stays visible after a refresh.
  const pageSize = 60;
  const pages = Math.ceil(visible.length / pageSize);
  const page = Math.floor(index / pageSize);
  const disabled = loading || writing || !!readError;
  async function run(action: Action, value?: string) {
    if (!current || disabled || pending.current) return;
    const { id } = current;
    pending.current = true;
    setWriting(true);
    setError(undefined);
    try {
      if (action === "task_isolated_approve") {
        if (!next.approvalId || next.approvalId !== current.approval?.approvalId) return;
        await workspace(action, { id, approvalId: next.approvalId, decision: value });
      } else if (action === "record") {
        await workspace("task_resolve", { id, status: "done", content: value });
        const draft = drafts.get(id);
        if (draft) delete draft.record;
        open(id);
      } else if (action === "task_reply" || action === "task_rerun" || action === "resend") {
        if (action === "resend") {
          await workspace("task_resolve", { id, status: "failed" });
          action = "task_rerun";
        }
        // A lost response may already have created the child in the task store.
        const key = JSON.stringify([id, action, value]);
        if (retry.current?.key !== key)
          retry.current = { key, requestId: crypto.getRandomValues(new Uint32Array(4)).join("-") };
        const child = await workspace<Task>(action, {
          id, requestId: retry.current.requestId,
          ...(action === "task_reply" ? { message: value } : {}),
        });
        retry.current = null;
        const draft = drafts.get(id);
        if (action === "task_reply" && draft) delete draft.task_reply;
        setTasks(prev => [child, ...prev.filter(t => t.id !== child.id)]);
        open(child.id);
      } else {
        await workspace(action, action === "task_resolve" ? { id, status: value } : { id });
        if (action === "task_remove") {
          drafts.delete(id);
          setTasks(prev => prev.filter(t => t.id !== id));
        }
      }
    } catch (e) {
      setError({ code: current.code, message: String(e) });
    } finally {
      pending.current = false;
      setWriting(false);
      await refresh();
    }
  }

  return (
    <main className="mb-main tc-center">
      <div className="mb-heading">
        <div className="tc-line"><h1>{tr("任务中心")}</h1><small>{visible.length} / {tasks.length}</small></div>
        {back}<Button disabled={writing || loading} onClick={() => void refresh()}><RefreshCw />{tr("刷新")}</Button>
      </div>
      <div className="tc-line tc-filters">
        <label><Search /><input type="search" aria-label={tr("搜索任务")} placeholder={tr("搜索编号、员工、项目或内容")}
          disabled={writing} value={query} onChange={e => search(e.target.value)} /></label>
        <select aria-label={tr("任务状态")} disabled={writing} value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">{tr("全部状态")}</option>
          {Object.entries(statuses).map(([id, name]) => <option key={id} value={id}>{tr(name)}</option>)}
        </select>
        {back && <>
          <select aria-label={text("项目", "Project")} value={project} onChange={e=>setProject(e.target.value)}><option value="">{text("全部项目","All projects")}</option>
            {[...new Set(tasks.map(t=>t.project))].filter(Boolean).map(p=><option key={p}>{p}</option>)}</select>
          <select aria-label={text("负责人","Owner")} value={person} onChange={e=>setPerson(e.target.value)}><option value="">{text("全部负责人","All owners")}</option>
            {[...new Set(tasks.map(owner))].map(p=><option key={p}>{p}</option>)}</select>
          <input type="date" aria-label={text("日期","Date")} value={day} onChange={e=>setDay(e.target.value)}/>
        </>}
        <select aria-label={tr("任务类型")} disabled={writing} value={kind} onChange={e => setKind(e.target.value)}>
          <option value="">{tr("全部类型")}</option>
          {[...new Set([kind, ...tasks.map(t => t.kind)])].filter(Boolean).map(id => (
            <option key={id} value={id}>{tr(kinds[id] ?? id)}</option>
          ))}
        </select>
        {pages > 1 && <label className="tc-pages">{text("页码", "Page")}
          <select aria-label={text("任务页码", "Task page")} disabled={writing} value={page}
            onChange={e => select(visible[Number(e.target.value) * pageSize].id)}>
            {Array.from({ length: pages }, (_, i) => <option key={i} value={i}>{i + 1} / {pages}</option>)}
          </select>
        </label>}
      </div>
      {!loading && missing && <p role="status">{text("原任务已不可用，已返回列表。","The task is no longer available. Showing the list.")}</p>}
      {stale && <div role="status"><strong>{stale.code} · {stale.prompt}</strong> <Status task={stale} />
        <p>{text("任务状态已变化，请重新选择任务。", "Task changed. Select a task to continue.")}</p></div>}
      {readError && <p role="alert" className="tc-error">{tr("读取任务失败，请刷新重试。")}{boardError(readError.message)}</p>}
      {error && <div role="alert" className="tc-line tc-error">{error.code} {tr("操作失败。")}{boardError(error.message)}<Button variant="link" onClick={() => setError(undefined)}>{tr("关闭提示")}</Button></div>}
      {visible.length ? (
        <div className="tc-split">
          <nav key={"page-" + page} className="tc-list" aria-label={tr("任务列表")}>
            {visible.slice(page * pageSize, (page + 1) * pageSize).map(t => (
              <button key={t.id} aria-current={t.id === current?.id} disabled={writing} onClick={() => select(t.id)}>
                <span className="tc-line"><Status task={t} /><small>{dates[boardLocale()].format(t.createdAt)}</small></span>
                <b>{t.prompt}</b>
                <small>{owner(t)} · {t.code}</small>
              </button>
            ))}
          </nav>
          {current && <TaskDetail key={"task-" + current.id} task={current} tasks={tasks} byId={byId} disabled={disabled} run={run} open={open} drafts={drafts} />}
        </div>
      ) : !readError && (
        <div className="tc-empty" role="status">
          {loading ? tr("正在读取任务…") : tasks.length ? tr("没有匹配的任务") : tr("暂无任务记录")}
          {!loading && (query || kind || status || project || person || day) && <Button onClick={() => open("")}>{tr("清除筛选")}</Button>}
        </div>
      )}
    </main>
  );
}
