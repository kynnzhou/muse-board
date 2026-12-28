import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { Team } from "./Team";
import { AgentAccess } from "./AgentAccess";
import { Studio } from "./Studio";
import { Archive, ListChecks, KeyRound, Clapperboard } from "lucide-react";
import { Assets } from "./Assets";
import { TaskCenter } from "./TaskCenter";
import { Employees } from "./Employees";
import { invoke } from "@tauri-apps/api/core";
import { readDrafts } from "./queue";
import { AssignmentReview } from "./AssignmentReview";
import {
  assignmentCurrent,
  assignmentText,
  originalTask,
  planAssignment,
  selectedChoices,
  type Choice,
} from "./assignment";
import { libraryStore } from "./library";
import { Button } from "./Button";
import { reviewMessages } from "./review";
import {
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Clock3,
  Copy,
  FileText,
  Hourglass,
  LayoutGrid,
  Layers3,
  List,
  ListTodo,
  LoaderCircle,
  MessageSquare,
  Minus,
  Moon,
  PanelLeft,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Square,
  Sun,
  UsersRound,
  X,
} from "lucide-react";
import { BoardQueue, busy, executing, type Job, type Phase } from "./queue";
import logo from "./art/mark.png";
import "./board.css";

const phases = {
  idle: ["空闲", Circle],
  running: ["生成中", LoaderCircle],
  sending: ["派发中", LoaderCircle],
  review: ["待审批", Hourglass],
  done: ["已回复", CircleCheck],
  error: ["异常", CircleAlert],
  queued: ["排队中", Clock3],
  disconnected: ["未登录", CircleDashed],
} as const;
const filters = ["全部", "进行中", "待处理", "已回复"] as const;
function matches(r: Job, f: string) {
  if (f === "进行中") return ["sending", "queued", "running"].includes(r.phase);
  if (f === "待处理")
    return ["error", "review", "disconnected"].includes(r.phase);
  return f === "全部" || r.phase === "done";
}
function Status({ phase }: { phase: Phase }) {
  const [label, Icon] = phases[phase];
  return (
    <span className={"mb-badge is-" + phase}>
      <Icon />
      {label}
    </span>
  );
}
function elapsed(time: number) {
  const s = Math.max(0, Math.floor((Date.now() - time) / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function quota({ account: a }: Job) {
  return (
    a.quotaText ||
    (typeof a.quotaPercent === "number"
      ? "剩余 " + a.quotaPercent + "%"
      : "暂无额度数据")
  );
}
function eligible(r: Job) {
  return r.account.authState === "authenticated" && !busy(r.phase);
}
const idOf = (r: Job) => r.account.uuid;
const name = (r: Job) => r.account.alias || "Muse";
const action = (r: Job) =>
  r.account.authState !== "authenticated"
    ? "去登录"
    : r.phase === "review"
      ? "前往审批"
      : "打开单聊";
type ReadReview = (uuid: string) => Promise<[string, number]>;
function ReviewStatus({ id, read }: { id: string; read: ReadReview }) {
  const [report, setReport] = useState<[string, number]>(["starting", 0]);
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    async function update() {
      try {
        const result = await read(id);
        if (!stopped) setReport(result);
      } catch {
        if (!stopped) setReport(["timeout", 0]);
      }
      if (!stopped) timer = window.setTimeout(update, 3000);
    }
    void update();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [id, read]);
  const [status, count] = report;
  return (
    <div className="mb-review-status" role="status">
      <span>{reviewMessages[status] ?? reviewMessages.missing}</span>
      {count > 0 && <strong>本页已点击 {count} 次</strong>}
    </div>
  );
}

export type BoardProps = {
  open: boolean;
  entry?: { account?: string };
  queue: BoardQueue;
  close(): void;
  add(): void;
  visit(id: string, web: boolean): Promise<void>;
  settings?(): void;
  updates?(): void;
  updateLabel?: string;
  manage?(id: string): void;
  readReview?: ReadReview;
  approval?(id: string, kind: "simple" | "browser" | "web" | "receive", enabled: boolean): Promise<void>;
  theme?(dark: boolean): void;
  windowAction?(action: string): void;
  demo?: () => void;
};
export function Board({
  open,
  entry,
  queue,
  close,
  add,
  visit,
  settings,
  updates,
  updateLabel,
  manage,
  readReview,
  approval,
  theme,
  windowAction,
  demo,
}: BoardProps) {
  const [filter, setFilter] = useState("全部"),
    [query, setQuery] = useState(""),
    [list, setList] = useState(false),
    [accounts, setAccounts] = useState(false),
    [team, setTeam] = useState(false);
  const [selected, select] = useState(""),
    [collapsed, collapse] = useState(false),
    [detail, showDetail] = useState(true),
    [drawer, showDrawer] = useState(false);
  const [page, setPage] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>(() => demo ? {} : readDrafts()),
    [checked, setChecked] = useState<Record<string, string>>({}),
    [review, setReview] = useState<string[]>([]),
    [batch, setBatch] = useState(false);
  const [savingApproval, setSavingApproval] = useState(false);
  const [plans, setPlans] = useState<Record<string, Choice[] | null>>({});
  const retries = useRef(new Map<string, { context: string; selected: Set<string> }>());
  const [verifying, setVerifying] = useState(false);
  const [reviewAlert, setReviewAlert] = useState("");
  useEffect(() => {
    if (!review.length) {
      setPlans({});
      return;
    }
    let active = true;
    for (const id of review) {
      const retry = retries.current.get(id);
      const selected = retry?.context === checked[id] ? retry.selected : undefined;
      const save = (choices: Choice[] | null) => {
        if (active) setPlans(prev => ({ ...prev, [id]: choices }));
      };
      if (demo) save([]);
      else libraryStore(id)
        .then(lib => save(planAssignment(lib, drafts[id], selected)))
        .catch(() => save(null));
    }
    return () => { active = false; };
    // Match once per review. A different account's failed send may restore its draft.
  }, [review]);
  useEffect(() => {
    if (!verifying || !open || !review.length) return;
    let active = true;
    const updates: Record<string, Choice[] | null> = {};
    // A batch must stay together if any of its previews needs another look.
    async function verify(id: string) {
      const choices = plans[id];
      if (!choices?.some(c => c.selected)) return;
      try {
        const lib = await libraryStore(id);
        if (!assignmentCurrent(lib, choices))
          updates[id] = planAssignment(lib, drafts[id], selectedChoices(choices));
      } catch {
        updates[id] = null;
      }
    }
    void Promise.all(review.map(verify)).then(() => {
      if (!active) return;
      setVerifying(false);
      if (Object.keys(updates).length) {
        setPlans(prev => ({ ...prev, ...updates }));
        setReviewAlert(Object.values(updates).includes(null)
          ? "部分资料无法读取，本批未派发。请重新核对或仅发送任务。"
          : "所选资料已更新或删除，本批未派发。请重新核对最新预览。");
        return;
      }
      send();
    });
    // Closing the dialog or returning to edit cancels an outstanding read.
    return () => { active = false; };
  }, [verifying, review, open]);
  const [notice, notify] = useState(""),
    [revision, tick] = useState(0),
    [refreshing, refresh] = useState(false);
  // An explicit session shortcut selects its destination once, preserving later edits.
  useEffect(() => {
    if (!open || !entry) return;
    setPage("");
    setTeam(false);
    setAccounts(entry.account !== undefined);
    setQuery("");
    setFilter("全部");
    if (entry.account) {
      select(entry.account);
      showDetail(true);
      showDrawer(window.matchMedia("(max-width: 1050px)").matches);
    }
  }, [open, entry]);
  const search = useRef<HTMLInputElement>(null),
    scroll = useRef<HTMLDivElement>(null);
  const platform =
    document.documentElement.dataset.platform ||
    (navigator.platform.startsWith("Win") ? "windows" : "macos");
  const compact = window.matchMedia("(max-width: 1050px)").matches;
  const dark = document.documentElement.dataset.theme === "dark";
  const confirming = review.length > 0,
    modal = batch || confirming;
  useEffect(() => {
    if (demo) return;
    try { queue.saveDrafts(drafts); }
    catch { notify("未能保存本机草稿，请检查可用空间"); }
  }, [drafts, queue, revision, demo]);
  useEffect(() => {
    queue.changed = () => tick((v) => v + 1);
    queue.restore = (id, text, original) => setDrafts((d) => ({ ...d, [id]: originalTask(text, original) }));
    return () => {
      queue.changed = () => {};
      queue.restore = () => {};
    };
  }, [queue]);
  useEffect(() => {
    // Keep only the in-flight selection or the draft restored by failure/recall.
    if (!retries.current.size) return;
    const rows = new Map(queue.rows().map(r => [idOf(r), r.phase]));
    for (const [id, retry] of retries.current) {
      const phase = rows.get(id);
      if (!phase || queue.contextKey(id) !== retry.context ||
          (!drafts[id] && phase !== "queued" && phase !== "sending"))
        retries.current.delete(id);
    }
  }, [queue, revision, drafts]);
  useEffect(() => {
    if (!open) {
      setReview([]);
      setBatch(false);
      showDrawer(false);
      return;
    }
    const redraw = () => tick((v) => v + 1);
    const timer = setInterval(redraw, 1000);
    window.addEventListener("resize", redraw);
    return () => {
      clearInterval(timer);
      window.removeEventListener("resize", redraw);
    };
  }, [open]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(""), 3100);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!open || modal) return;
    const key = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.defaultPrevented || document.querySelector(".team-dialog")) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
        ev.preventDefault();
        showDrawer(false);
        search.current?.select();
      }
      if (ev.key === "Escape") {
        if (page) { setPage(""); return; }
        if (drawer) showDrawer(false);
        else if (query) setQuery("");
        else if (document.activeElement?.matches("textarea,input"))
          (document.activeElement as HTMLElement).blur();
        else if (!demo) close();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, modal, drawer, query, demo, close, page]);
  if (!open) return null;
  const rows = queue.rows(),
    find = (id: string) => rows.find((r) => idOf(r) === id);
  const visible = rows.filter(
    (r) =>
      (accounts || matches(r, filter)) &&
      [name(r), r.account.groupName, r.prompt]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const current = visible.find((r) => idOf(r) === selected) ?? visible[0];
  const ready = visible.filter((r) => eligible(r) && drafts[idOf(r)]?.trim());
  const running = rows.filter((r) => executing(r.phase)).length;
  const approvals = rows.filter((r) => r.phase === "review");
  const outgoing = Object.fromEntries(review.map(id => [id, assignmentText(drafts[id] ?? "", plans[id] ?? [])]));
  const prepared = review.every(id => plans[id] && outgoing[id].length <= 60000);
  const valid = review.every((id) => {
    const r = find(id);
    return (
      !!r &&
      eligible(r) &&
      queue.contextKey(id) === checked[id] &&
      drafts[id]?.trim()
    );
  });
  const activeDetail = !page && !team && current && (compact ? drawer : detail);
  const art = (r: Job) => "mb-art art-" + (rows.indexOf(r) % 6);
  function reset() {
    setPage("");
    setQuery("");
    setFilter("全部");
    scroll.current?.scrollTo(0, 0);
  }
  function navigate(value: boolean) {
    reset();
    setTeam(false);
    setAccounts(value);
    showDrawer(false);
  }
  function inspect(r: Job) {
    select(idOf(r));
    showDetail(true);
    showDrawer(compact);
  }
  function edit(id: string, text: string) {
    retries.current.delete(id);
    setDrafts((d) => ({ ...d, [id]: text }));
  }
  function retract(r: Job) {
    const restore = queue.canRestore(idOf(r));
    if (restore) queue.restore(idOf(r), r.prompt, queue.originalText(idOf(r)));
    queue.remove(idOf(r));
    reset();
    notify(restore ? "已撤回，内容保留在草稿中" : "已撤回团队中心请求");
  }
  function check(jobs: Job[]) {
    const ids = jobs.map(idOf);
    setVerifying(false);
    setReviewAlert("");
    setPlans({});
    setChecked(Object.fromEntries(ids.map((id) => [id, queue.contextKey(id)])));
    setReview(ids);
  }
  function send() {
    const available = new Set(queue.rows().filter(eligible).map(idOf));
    if (
      !valid ||
      !prepared ||
      queue.warning ||
      review.some(id => !available.has(id) || queue.contextKey(id) !== checked[id])
    )
      return;
    const ids = queue.enqueue(outgoing, true, drafts);
    for (const id of ids)
      retries.current.set(id, {
        context: checked[id],
        selected: selectedChoices(plans[id] ?? []),
      });
    setDrafts((d) =>
      Object.fromEntries(Object.entries(d).filter(([id]) => !ids.includes(id))),
    );
    notify(ids.length + " 项已加入队列");
    setReview([]);
    setBatch(false);
    reset();
    select(ids[0] ?? "");
  }
  function drag(ev: MouseEvent) {
    if (
      ev.button === 0 &&
      !(ev.target as HTMLElement).closest("button,input,label,select")
    )
      windowAction?.(ev.detail === 2 ? "toggle_maximize" : "start_dragging");
  }
  function go(r: Job) {
    void visit(idOf(r), accounts).catch((err) => notify(String(err)));
  }
  function input(r: Job) {
    const id = idOf(r);
    return (
      <textarea
        aria-label={name(r) + " 的任务"}
        maxLength={60000}
        value={drafts[id] ?? ""}
        placeholder={"给「" + name(r) + "」分配任务…"}
        onChange={(ev) => edit(id, ev.target.value)}
        onKeyDown={(ev) => {
          if (
            !ev.nativeEvent.isComposing &&
            ev.key === "Enter" &&
            (ev.metaKey || ev.ctrlKey)
          ) {
            ev.preventDefault();
            check(batch ? ready : drafts[id]?.trim() ? [r] : []);
          }
        }}
      />
    );
  }
  function stamp(r: Job) {
    const m = r.message;
    if (!m?.createdAtMs) return null;
    return (
      <time title={new Date(m.createdAtMs).toLocaleString()}>
        {r.phase === "running" ? (
          <>
            <Clock3 />
            {elapsed(m.createdAtMs)}
          </>
        ) : (
          new Date(m.createdAtMs).toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })
        )}
      </time>
    );
  }
  function card(r: Job) {
    const { account: a, phase, prompt } = r;
    const draft = drafts[a.uuid]?.trim();
    return (
      <button
        key={a.uuid}
        className="mb-row"
        data-phase={phase}
        aria-pressed={!!activeDetail && r === current}
        onClick={() => inspect(r)}
      >
        <span className="mb-cover">
          <span className={art(r)} />
          <span className="mb-id">
            <strong title={name(r)}>{name(r)}</strong>
            <small title={quota(r)}>
              {accounts ? a.groupName || "未分组" : quota(r)}
            </small>
          </span>
        </span>
        <span className="mb-summary">
          <span className="mb-line">
            <Status phase={phase} />
            {draft ? (
              <span className="mb-draft">
                <Pencil />
                草稿
              </span>
            ) : (
              stamp(r)
            )}
          </span>
          <span className="mb-task">
            {accounts
              ? a.authState === "authenticated"
                ? "已登录 · " + quota(r)
                : "需要登录 Muse"
              : draft ||
                prompt ||
                r.error ||
                (phase === "disconnected"
                  ? "登录后即可分配任务"
                  : "等待分配任务")}
          </span>
        </span>
        <ChevronRight className="mb-next" />
      </button>
    );
  }
  function inspector(r: Job) {
    const { account: a, phase, prompt, message: m, error } = r,
      id = a.uuid;
    return (
      <aside className="mb-detail" aria-label="详情" key={id}>
        <div className="mb-detail-head">
          <strong>{accounts ? "账号详情" : "任务详情"}</strong>
          <Button
            variant="icon"
            aria-label="收起详情"
            onClick={() => (compact ? showDrawer(false) : showDetail(false))}
          >
            <X />
          </Button>
        </div>
        <div className="mb-detail-body">
          <div className="mb-person">
            <span className={art(r)} />
            <strong title={name(r)}>{name(r)}</strong>
            <Status phase={phase} />
          </div>
          <div className="mb-meta">
            <span>账号额度</span>
            <span>{quota(r)}</span>
          </div>
          {typeof a.quotaPercent === "number" && (
            <div className="mb-meter">
              <i
                style={{
                  width: Math.max(0, Math.min(100, a.quotaPercent)) + "%",
                }}
              />
            </div>
          )}
          {accounts && (
            <>
              <div className="mb-meta">
                <span>登录状态</span>
                {a.authState === "authenticated" ? "已登录" : "需登录"}
              </div>
              <div className="mb-meta">
                <span>分组</span>
                {a.groupName || "未分组"}
              </div>
              <div className="mb-meta">
                <span>会话模式</span>
                {a.lightweightChat ? "轻量单聊" : "网页"}
              </div>
              {approval && (
                <div className="mb-approval-settings">
                  <div className="mb-approval-head">
                    <strong>自动审批</strong>
                    <span>{demo ? "本地模拟" : savingApproval ? "保存中…" : Object.values(a.museAutoApproval ?? {}).some(Boolean) ? "后台运行已开启" : "仅此账号"}</span>
                  </div>
                  {([
                    ["simple", "脚本模式 · 四种按钮"],
                    ["browser", "使用浏览器"],
                    ["web", "访问网页"],
                    ["receive", "接收单个文件"],
                  ] as const).filter(([kind]) => !a.museAutoApproval?.simple || kind === "simple").map(([kind, label]) => (
                    <label className="mb-approval-toggle" key={kind}>
                      <span>{label}</span>
                      <input
                        type="checkbox"
                        role="switch"
                        disabled={savingApproval}
                        checked={Boolean(a.museAutoApproval?.[kind])}
                        onChange={async (event) => {
                          const enabled = event.currentTarget.checked;
                          setSavingApproval(true);
                          try {
                            await approval(id, kind, enabled);
                          } catch (error) {
                            window.alert("自动审批设置异常：" + String(error));
                          } finally {
                            setSavingApproval(false);
                          }
                        }}
                      />
                    </label>
                  ))}
                  {readReview && Object.values(a.museAutoApproval ?? {}).some(Boolean) && (
                    <ReviewStatus key={id} id={id} read={readReview} />
                  )}
                  <small>脚本模式自动点「使用浏览器」「允许一次」「允许」「接受」，包括上传和多文件接收。关闭后恢复分项设置。</small>
                  <small>后台处理当前及后续待审请求，不限联系人或网站。仅在任务来源可信时开启。</small>
                </div>
              )}
              {manage && (
                <Button onClick={() => manage(id)}>
                  <Settings2 />
                  账号设置
                </Button>
              )}
            </>
          )}
          <section>
            <div className="mb-caption">
              <FileText />
              任务内容{stamp(r)}
            </div>
            <p>{prompt || "暂无任务"}</p>
          </section>
          {(error || m || busy(phase)) && (
            <section>
              <div className="mb-caption">
                <MessageSquare />
                {error
                  ? "派发提示"
                  : phase === "queued"
                    ? "队列状态"
                    : "最新回复"}
                {m?.content && (
                  <Button
                    aria-label="复制回复"
                    variant="icon"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(m.content);
                        notify("回复已复制");
                      } catch {
                        notify("请选中回复文本后复制");
                      }
                    }}
                  >
                    <Copy />
                  </Button>
                )}
              </div>
              <p>
                {error ||
                  m?.content ||
                  m?.stageLabel ||
                  (phase === "queued"
                    ? "等待空闲并发位"
                    : phase === "review"
                      ? "请打开单聊确认审批"
                      : phase === "done"
                        ? "请在单聊中查看完整结果"
                        : "正在等待回复…")}
              </p>
              {phase === "running" && (
                <div className="mb-stream">
                  <i />
                  <i />
                  <i />
                </div>
              )}
              {phase === "error" && eligible(r) && prompt && !drafts[id] && (
                <Button onClick={() => edit(id, originalTask(prompt))}>填入草稿</Button>
              )}
            </section>
          )}
        </div>
        <div className="mb-detail-end">
          {eligible(r) && !accounts && (
            <div className="mb-composer">
              {input(r)}
              <div>
                <small>{platform === "windows" ? "Ctrl" : "⌘"} ↵ 核对</small>
                <Button
                  variant="primary"
                  aria-label="核对当前任务"
                  disabled={!drafts[id]?.trim() || !!queue.warning}
                  onClick={() => check([r])}
                >
                  <Send />
                </Button>
              </div>
            </div>
          )}
          {phase === "queued" ? (
            <Button onClick={() => retract(r)}>撤回</Button>
          ) : (
            <Button
              variant={
                phase === "review" || phase === "disconnected"
                  ? "primary"
                  : "outline"
              }
              disabled={savingApproval}
              onClick={() => go(r)}
            >
              {accounts && a.authState === "authenticated" ? "打开 Muse 网页" : action(r)}
              <ArrowUpRight />
            </Button>
          )}
        </div>
      </aside>
    );
  }
  return (
    <div
      className={
        "mb-panel" +
        (collapsed ? " folded" : "") +
        (activeDetail ? " showing" : "") +
        (demo ? " demo" : "")
      }
    >
      <nav className="mb-nav" aria-label="主导航">
        <div className="mb-brand" onMouseDown={drag}>
          <img src={logo} alt="" />
          <b>Muse Board</b>
        </div>
        <div className="mb-links">
          <Button
            variant="link"
            aria-label="任务工作台"
            aria-pressed={!page && !team && !accounts}
            onClick={() => navigate(false)}
          >
            <LayoutGrid />
            <span>任务工作台</span>
          </Button>
          <Button
            variant="link"
            aria-label="账号管理"
            aria-pressed={!page && !team && accounts}
            onClick={() => navigate(true)}
          >
            <UsersRound />
            <span>账号管理</span>
          </Button>
          {!demo && <Button variant="link" aria-label="团队中心" aria-pressed={!page && team}
            onClick={() => { reset(); setTeam(true); showDrawer(false); }}>
            <BookOpen /><span>团队中心</span>
          </Button>}
          {!demo && ([
            ["员工", UsersRound], ["任务记录", ListChecks], ["创作台", Clapperboard], ["素材库", Archive], ["外部接入", KeyRound],
          ] as const).map(([name, Icon]) => (
            <Button key={name} variant="link" aria-label={name} aria-pressed={page === name}
              onClick={() => { setPage(name); setTeam(false); showDrawer(false); }}>
              <Icon/><span>{name}</span>
            </Button>
          ))}
          {demo && (
            <Button
              variant="link"
              aria-label="五账号试跑"
              onClick={() => {
                demo();
                navigate(false);
                setBatch(true);
              }}
            >
              <Play />
              <span>五账号试跑</span>
            </Button>
          )}
          {!demo && (
            <Button variant="link" aria-label="会话中心" onClick={close}>
              <MessageSquare />
              <span>会话中心</span>
            </Button>
          )}
        </div>
        <div className="mb-subtitle">
          <span>Muse 账号 · {rows.length}</span>
          <Button variant="icon" aria-label="添加账号" onClick={add}>
            <Plus />
          </Button>
        </div>
        <div className="mb-shortcuts">
          {rows.map((r) => (
            <Button
              key={idOf(r)}
              variant="link"
              title={name(r)}
              aria-pressed={team ? idOf(r) === (find(selected) || rows[0]).account.uuid : undefined}
              onClick={() => {
                reset();
                if (team) select(idOf(r)); else inspect(r);
              }}
            >
              <span className={art(r)} />
              <span>{name(r)}</span>
              <i className={"is-" + r.phase} aria-label={phases[r.phase][0]} />
            </Button>
          ))}
        </div>
        <div className="mb-bottom">
          {demo && <small title="本地模拟，不连接 Muse">离线演示</small>}
          {updates && (
            <Button variant="link" aria-label="检查更新" title={updateLabel || "检查更新"} onClick={updates}>
              <RefreshCw />
              <span>{updateLabel || "检查更新"}</span>
              {updateLabel && <i className="mb-release-dot" />}
            </Button>
          )}
          {settings && (
            <Button variant="link" aria-label="应用设置" onClick={settings}>
              <Settings2 />
              <span>应用设置</span>
            </Button>
          )}
          <Button
            variant="link"
            aria-label={dark ? "浅色模式" : "深色模式"}
            onClick={() => {
              theme?.(!dark);
              tick((v) => v + 1);
            }}
          >
            {dark ? <Sun /> : <Moon />}
            <span>{dark ? "浅色模式" : "深色模式"}</span>
          </Button>
        </div>
      </nav>
      <header className="mb-top" onMouseDown={drag}>
        <Button
          variant="icon"
          aria-label="切换侧栏"
          onClick={() => collapse(!collapsed)}
        >
          <PanelLeft />
        </Button>
        <div className="mb-crumb">
          工作空间
          <ChevronRight />
          <strong>{page || (team ? "团队中心" : accounts ? "账号管理" : "任务工作台")}</strong>
        </div>
        {page ? <div style={{flex:1}} /> : <label className="mb-search">
          <Search />
          <input
            ref={search}
            placeholder={team ? "搜索当前资料" : "搜索账号或任务"}
            aria-label={team ? "搜索当前资料" : "搜索账号或任务"}
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
          />
          {query ? (
            <Button
              variant="icon"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X />
            </Button>
          ) : (
            <kbd>{platform === "windows" ? "Ctrl K" : "⌘ K"}</kbd>
          )}
        </label>}
        <Button
          variant="icon"
          aria-label="刷新状态"
          disabled={refreshing}
          onClick={async () => {
            refresh(true);
            await queue.refresh();
            refresh(false);
            if (!queue.warning) notify("已刷新账号状态");
          }}
        >
          <RefreshCw className={refreshing ? "mb-spin" : ""} />
        </Button>
        <Button
          variant="icon"
          aria-label="切换详情"
          aria-pressed={!!activeDetail}
          disabled={!current || team || !!page}
          onClick={() => (compact ? showDrawer(!drawer) : showDetail(!detail))}
        >
          <PanelRight />
        </Button>
        {windowAction && platform === "windows" && (
          <div className="mb-win">
            <Button
              variant="icon"
              aria-label="最小化"
              onClick={() => windowAction?.("minimize")}
            >
              <Minus />
            </Button>
            <Button
              variant="icon"
              aria-label="最大化或还原"
              onClick={() => windowAction?.("toggle_maximize")}
            >
              <Square />
            </Button>
            <Button
              variant="icon"
              aria-label="关闭窗口"
              onClick={() => windowAction?.("close")}
            >
              <X />
            </Button>
          </div>
        )}
      </header>
      {page === "员工" ? <Employees accounts={rows.map(r => r.account)} dispatch={async (employeeId, prompt, revision, autonomous) => {
        const requestId = crypto.getRandomValues(new Uint32Array(4)).join("-");
        await invoke("board_workspace", {action: "task_create", args: {employeeId, prompt, revision, requestId, autonomous}});
      }}/> : page === "任务记录" ? <TaskCenter/> : page === "外部接入" ? <AgentAccess/> : page === "创作台" ? <Studio accounts={rows.map(r => r.account)}/> : page === "素材库" ? <Assets/> : team ? <Team queue={queue} rows={rows} selected={selected} select={select} query={query} clear={reset} notify={notify} add={add} /> :
      <main className="mb-main">
        <div className="mb-heading">
          <h1>{accounts ? "账号管理" : "任务工作台"}</h1>
          {!!rows.length &&
            (accounts ? (
              <Button variant="primary" onClick={add}>
                <Plus />
                添加账号
              </Button>
            ) : (
              <Button variant="primary" onClick={() => setBatch(true)}>
                <Plus />
                新建任务{ready.length ? " · " + ready.length : ""}
              </Button>
            ))}
        </div>
        {!!rows.length && (
          <div className="mb-toolbar">
            {accounts ? (
              <span>
                {rows.length} 个账号 ·{" "}
                {
                  rows.filter((r) => r.account.authState === "authenticated")
                    .length
                }{" "}
                个已登录
              </span>
            ) : (
              <Tabs.Root
                value={filter}
                onValueChange={(f) => {
                  setFilter(f);
                  scroll.current?.scrollTo(0, 0);
                }}
              >
                <Tabs.List aria-label="任务状态">
                  {filters.map((f) => (
                    <Tabs.Trigger key={f} value={f}>
                      {f}
                      <b>{rows.filter((r) => matches(r, f)).length}</b>
                    </Tabs.Trigger>
                  ))}
                </Tabs.List>
              </Tabs.Root>
            )}
            <div className="mb-switch">
              <Button
                variant="icon"
                aria-label="网格视图"
                aria-pressed={!list}
                onClick={() => setList(false)}
              >
                <LayoutGrid />
              </Button>
              <Button
                variant="icon"
                aria-label="列表视图"
                aria-pressed={list}
                onClick={() => setList(true)}
              >
                <List />
              </Button>
            </div>
          </div>
        )}
        <div className="mb-scroll" ref={scroll}>
          {visible.length ? (
            <div className={list ? "mb-list" : "mb-grid"}>
              {visible.map(card)}
              {!query && filter === "全部" && (
                <button type="button" className="mb-add" onClick={add}>
                  <Plus />
                  添加 Muse 账号
                </button>
              )}
            </div>
          ) : (
            <div className="mb-empty">
              {rows.length ? (
                <>
                  <Search />
                  <strong>没有匹配的账号</strong>
                  <Button onClick={reset}>显示全部</Button>
                </>
              ) : (
                <>
                  <div className="mb-panorama" />
                  <strong>添加第一个 Muse 账号</strong>
                  <p>逐个登录你的账号，再为每个账号分配独立任务。</p>
                  <Button variant="primary" onClick={add}>
                    <Plus />
                    添加 Muse 账号
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      </main>}
      {activeDetail && (
        <>
          {compact && (
            <button
              className="mb-scrim"
              aria-label="关闭侧面板"
              onClick={() => showDrawer(false)}
            />
          )}
          {inspector(current)}
        </>
      )}
      <footer className="mb-footer">
        <Layers3 />
        <strong>任务队列</strong>
        <span>{queue.stopped ? "已暂停" : running + " 运行中"}</span>
        {!!approvals.length && (
          <Button variant="link" title="查看等待审批的单聊，等待期间不占并发名额"
            onClick={() => {
              navigate(false);
              setFilter("待处理");
              inspect(approvals[0]);
            }}>
            {approvals.length} 待审批
          </Button>
        )}
        <span>{queue.count} 排队</span>
        <Button
          variant="icon"
          disabled={!!queue.warning}
          aria-label={queue.stopped ? "继续派发" : "暂停派发"}
          title={
            queue.stopped ? "继续派发" : "暂停后续派发，已发送任务继续执行"
          }
          onClick={() => queue.pause(!queue.stopped)}
        >
          {queue.stopped ? <Play /> : <Pause />}
        </Button>
        <label title="仅限制新派发。审批通过后原任务可恢复，运行数可能暂时超过上限。">
          并发上限
          <select
            aria-label="并发上限"
            value={queue.max}
            onChange={(ev) => queue.setLimit(Number(ev.target.value))}
          >
            {Array.from({ length: 10 }, (_, i) => (
              <option key={i}>{i + 1}</option>
            ))}
          </select>
        </label>
      </footer>
      {(queue.warning || notice) && (
        <div className="mb-toast" role="status">
          {queue.warning || notice}
        </div>
      )}
      <Dialog.Root
        open={modal}
        onOpenChange={(v) => {
          if (!v) {
            setReview([]);
            setBatch(false);
          }
        }}
      >
        <Dialog.Overlay className="mb-shade" />
        <Dialog.Content
          className="mb-dialog"
          onEscapeKeyDown={(ev) => {
            if (batch && confirming) {
              ev.preventDefault();
              setReview([]);
            }
          }}
        >
          <div className="mb-heading">
            <Dialog.Title>
              {confirming
                ? "核对 " + review.length + " 个账号的任务"
                : "新建任务"}
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="icon" aria-label="关闭任务编辑">
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <Dialog.Description>
            {confirming
              ? "任务和勾选的资料将发到各自的当前轻量单聊，沿用已有上下文。"
              : "为当前筛选范围内的账号分别填写任务，留空的账号会跳过。"}
          </Dialog.Description>
          {confirming && reviewAlert && <p role="alert">{reviewAlert}</p>}
          <div className="mb-fields" key={confirming ? "confirm" : "edit"}>
            {confirming
              ? review.map((id) => (
                  <section key={id}>
                    <strong>{find(id)?.account.alias || "账号已移除"}</strong>
                    <p>{drafts[id]}</p>
                    <AssignmentReview
                      disabled={verifying}
                      choices={plans[id]}
                      text={outgoing[id]}
                      update={choices => setPlans(prev => ({ ...prev, [id]: choices }))}
                    />
                  </section>
                ))
              : visible.map((r) => (
                  <section key={idOf(r)}>
                    <div className="mb-person">
                      <span className={art(r)} />
                      <strong>{name(r)}</strong>
                      <Status phase={r.phase} />
                    </div>
                    {eligible(r) && input(r)}
                  </section>
                ))}
            {!visible.length && <p>当前没有匹配的账号，请返回修改筛选条件。</p>}
          </div>
          <div className="mb-dialog-end">
            <small>
              {queue.warning ||
                (confirming && !valid
                  ? "账号或对话已变化，请返回检查。"
                  : queue.stopped
                    ? "队列已暂停，恢复后派发"
                    : !confirming && !visible.some(eligible)
                      ? "当前没有可派发的账号"
                      : "并发上限 " + queue.max)}
            </small>
            {confirming ? (
              <>
                <Button onClick={() => setReview([])}>返回修改</Button>
                <Button
                  variant="primary"
                  disabled={verifying || !valid || !prepared || !!queue.warning}
                  onClick={() => setVerifying(true)}
                >
                  <Check />
                  {verifying ? "正在复核资料…" : "确认派发"}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                disabled={!ready.length || !!queue.warning}
                onClick={() => check(ready)}
              >
                <ListTodo />
                核对任务 ({ready.length})
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
