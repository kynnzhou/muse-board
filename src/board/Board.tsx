import { getLanguage, tBackend } from "../i18n";
import { boardError, tr, type BoardNotice } from "./boardMessages";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { GettingStarted } from "./GettingStarted";
import { deferredPage } from "./deferredPage";
import { Archive, ListChecks, KeyRound, Clapperboard } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { readDrafts } from "./queue";
import { quotaLabel, type Policy } from "./taskScheduler";
import type { ManagerSnapshot, ProxyTestResult } from "../types";
import { planUsage } from "./quota";
import { ApprovalRules, approvalEnabled, type SaveApprovalRules } from "./ApprovalRules";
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
import { discoveryMessage, type MuseReviewReport } from "./review-status";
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
  Contact,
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
import "./schedule.css";
import { text } from "./productionLanguage";
import { LakeShell, preference, remember, type LakeHost } from "./LakeShell";

const Team = deferredPage(() => import("./Team").then(module => module.Team));
const AgentAccess = deferredPage<NonNullable<Parameters<typeof import("./AgentAccess").AgentAccess>[0]>>(() => import("./AgentAccess").then(module => module.AgentAccess));
const Studio = deferredPage(() => import("./Studio").then(module => module.Studio));
const Assets = deferredPage<NonNullable<Parameters<typeof import("./Assets").Assets>[0]>>(() => import("./Assets").then(module => module.Assets));
const TaskCenter = deferredPage<NonNullable<Parameters<typeof import("./TaskCenter").TaskCenter>[0]>>(() => import("./TaskCenter").then(module => module.TaskCenter));
const Employees = deferredPage(() => import("./Employees").then(module => module.Employees));

const phases = {
  idle: ["空闲", Circle],
  cancelled: ["已取消", X],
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
  if (f === "待审批") return r.phase === "review";
  if (f === "异常") return r.phase === "error" || r.phase === "disconnected";
  if (f === "排队中") return r.phase === "queued";
  if (f === "进行中") return ["sending", "queued", "running"].includes(r.phase);
  if (f === "待处理")
    return ["error", "review", "disconnected"].includes(r.phase);
  return f === "全部" || r.phase === "done";
}
function Status({ phase }: { phase: Phase }) {
  const [label, Icon] = phases[phase];
  return (
    <span key={phase} className={"mb-badge is-" + phase}>
      <Icon />
      {tr(label)}
    </span>
  );
}
function elapsed(time: number) {
  const s = Math.max(0, Math.floor((Date.now() - time) / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const update = () => { if (!document.hidden) tick(n => n + 1); };
    const timer = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return <>{elapsed(since)}</>;
}

function Cooldown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const remaining = until - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [until, now]);
  return until > Date.now() ? <small>{tr("视频冷却至")} {new Date(until).toLocaleString(getLanguage())}</small> : null;
}

function quotaText(value: string) {
  if (getLanguage() !== "en") return value;
  // Muse also sends spaced dates such as “12 月 27 日重置”.
  return value.replace(/(\d)\s*([年月日])\s*/g, "$1$2").split(" · ").map(part => tr(tBackend(part))).join(" · ");
}
function quota({ account: a }: Job) {
  return quotaLabel(a, quotaText);
}
function eligible(r: Job) {
  return r.account.authState === "authenticated" && !busy(r.phase) && !r.hold;
}
const idOf = (r: Job) => r.account.uuid;
const name = (r: Job) => r.account.alias || "Muse";
const action = (r: Job) =>
  r.account.authState !== "authenticated"
    ? "去登录"
    : r.phase === "review"
      ? "前往审批"
      : "打开单聊";
type ReadReview = (uuid: string) => Promise<MuseReviewReport>;
function ReviewStatus({ id, read }: { id: string; read: ReadReview }) {
  const [report, setReport] = useState<MuseReviewReport>(["starting", 0]);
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
  const [status, count, health] = report;
  return (
    <div className="mb-review-status" role="status">
      <span>{tr(reviewMessages[status] ?? reviewMessages.missing)}</span>
      {health && <span>{discoveryMessage(health)}</span>}
      {count > 0 && <strong>{tr("本页已点击 {0} 次", count)}</strong>}
    </div>
  );
}

function Practice() {
  const [prompt, edit] = useState(text("给一幅清晨的湖景取名", "Title a picture of a lake at dawn"));
  const [step, next] = useState(0);
  return <section className="lake-practice">
    <div className="mb-cover"><span className="mb-art art-0"/><b>{text("示例账号","Sample account")}</b></div>
    <textarea value={prompt} readOnly={step > 0} onChange={e=>edit(e.target.value)}/>
    {step < 2 ? <Button variant="primary" disabled={!prompt.trim()} onClick={()=>next(step+1)}>
      {step ? text("模拟派发","Simulate dispatch") : tr("核对任务")}</Button> : <>
      <strong>{text("示例回复 · 晨雾初开", "Sample reply · First light")}</strong>
      <Button onClick={()=>next(0)}>{text("再试一次","Try again")}</Button></>}
  </section>;
}

export type BoardProps = {
  lake?: LakeHost;
  open: boolean;
  entry?: { account?: string; history?: boolean; studio?: string };
  queue: BoardQueue;
  close(): void;
  add(): void;
  visit(id: string, web?: boolean): Promise<void>;
  settings?(): void;
  updates?(): void;
  updateLabel?: string;
  manage?(id: string): void;
  readReview?: ReadReview;
  approval?(id: string, kind: "simple" | "browser" | "web" | "receive", enabled: boolean): Promise<void>;
  approvalRules?: SaveApprovalRules;
  theme?(dark: boolean): void;
  windowAction?(action: string): void;
  demo?: () => void;
};
export function Board({
  lake,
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
  approvalRules,
  theme,
  windowAction,
  demo,
}: BoardProps) {
  const [filter, setFilter] = useState("全部"),
    [query, setQuery] = useState(""),
    [list, setList] = useState(() => !!lake && (preference("view") ?? (queue.rows().length ? "cards" : "tasks")) === "tasks"),
    [accounts, setAccounts] = useState(false),
    [team, setTeam] = useState(false);
  const [selected, select] = useState(""),
    [collapsed, collapse] = useState(false),
    [detail, showDetail] = useState(true),
    [drawer, showDrawer] = useState(false);
  const [page, setPage] = useState("");
  const [practice, setPractice] = useState(false);
  const [firstUse] = useState(() => !queue.rows().length);
  const [sharedText, fill] = useState("");
  const [teamQuery, findLibrary] = useState("");
  const scrollTop = useRef(0);
  const [target, setTarget] = useState("");
  const [studioReady, startStudio] = useState(false);
  const [incoming, setIncoming] = useState("");
  const inStudio = page === "创作台" && open;
  useEffect(() => { if (inStudio) startStudio(true); }, [inStudio]);
  const consumed = useRef(entry && !open ? entry : undefined);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => demo ? {} : readDrafts()),
    [checked, setChecked] = useState<Record<string, string>>({}),
    [review, setReview] = useState<string[]>([]),
    [batch, setBatch] = useState(false);
  const [savingApproval, setSavingApproval] = useState(false);
  const [grant, setGrant] = useState<{ id: string; account: string; label: string;
    kind: Parameters<NonNullable<BoardProps["approval"]>>[1] }>();
  const approvalScope = tr("后台处理当前及后续待审请求，不限联系人或网站。仅在任务来源可信时开启。");
  const scriptScope = tr("脚本模式自动点「使用浏览器」「允许一次」「允许」「接受」，包括上传和多文件接收。关闭后恢复分项设置。");
  async function saveApproval(id: string, kind: NonNullable<typeof grant>["kind"], enabled: boolean) {
    if (!approval || savingApproval) return;
    setSavingApproval(true);
    try {
      await approval(id, kind, enabled);
    } catch (error) {
      window.alert(tr("自动审批设置异常：") + boardError(tBackend(String(error))));
    } finally {
      setSavingApproval(false);
    }
  }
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
  const [notice, notify] = useState<BoardNotice>(""),
    [revision, tick] = useState(0),
    [refreshing, refresh] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [checkingProxy, setCheckingProxy] = useState("");
  const [isolatedDraft, setIsolatedDraft] = useState({ messageId: "", text: "" });
  const [creatingTopic, setCreatingTopic] = useState(false);
  const lastTopic = useRef<{ key: string; requestId: string } | null>(null);
  async function sendIsolated(accountId: string, sourceMessageId: string) {
    if (creatingTopic || sourceMessageId !== isolatedDraft.messageId || !isolatedDraft.text.trim()) return;
    const prompt = isolatedDraft.text.trim();
    const key = JSON.stringify([accountId, sourceMessageId, prompt]);
    if (lastTopic.current?.key !== key) lastTopic.current = { key, requestId: crypto.randomUUID() };
    setCreatingTopic(true);
    try {
      await invoke("board_workspace", { action: "task_isolated", args: {
        accountId, sourceMessageId, prompt, requestId: lastTopic.current.requestId,
      }});
      setIsolatedDraft({ messageId: "", text: "" });
      lastTopic.current = null;
      setTarget("");
      setPage("任务记录");
      showDrawer(false);
      notify("独立话题已登记，请在任务中心查看回复和审批");
    } catch (e) { notify(String(e)); }
    finally { setCreatingTopic(false); }
  }
  const waitingVisit = useRef(new Set<string>());
  async function schedule(setting = "", value?: string | number | boolean, accountId?: string) {
    setScheduling(true);
    try {
      await queue.configure(async policy => {
        if (!demo) return invoke<Policy>("board_workspace", { action: "task_schedule", args: { setting, value, accountId } });
        if (setting === "limit") policy.limit = Number(value);
        if (setting === "paused") policy.paused = Boolean(value);
        return policy;
      });
      if (setting === "mode" && accountId) {
        waitingVisit.current.delete(accountId);
        if (value === "now") await visit(accountId, true);
        if (value === "afterCurrent") {
          waitingVisit.current.add(accountId);
          tick(v => v + 1);
        }
      }
    } catch (e) { notify(String(e)); }
    finally { setScheduling(false); }
  }
  useEffect(() => { if (!demo) void schedule(); }, [queue]);
  useEffect(() => {
    if (demo || (!open && !queue.count)) return;
    let stopped = false;
    let timer: number;
    async function sync() {
      if (document.hidden && !queue.count && !queue.active) {
        timer = window.setTimeout(sync, 5000);
        return;
      }
      try {
        const next = await invoke<typeof queue.reservations>("board_workspace", { action: "task_reservations", args: {} });
        if (!stopped) queue.updateReservations(next);
      } catch { if (!stopped) notify("无法核对独立任务占用，请刷新后重试"); }
      if (!stopped) timer = window.setTimeout(sync, 5000);
    }
    void sync();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [queue, demo, open, creatingTopic, queue.count]);
  useEffect(() => {
    if (!open || scheduling) return;
    for (const row of queue.rows()) {
      const id = idOf(row);
      if (!waitingVisit.current.has(id) || row.phase === "sending" || row.topics?.length || queue.reservations.accounts.includes(id)) continue;
      waitingVisit.current.delete(id);
      if (queue.policy.modes[id] === "afterCurrent") {
        void visit(id, true).catch(e => notify(String(e)));
        break;
      }
    }
  }, [queue, revision, scheduling, visit, open]);
  async function checkProxy({ account: a }: Job) {
    setCheckingProxy(a.uuid);
    const expected = !!(a.proxyPoolId || a.proxyUrl || a.proxyViaRelay);
    try {
      const result = await invoke<ProxyTestResult>("test_account_proxy", {
        providerId: "muse", accountUuid: a.uuid, proxyUrl: a.proxyUrl ?? "", proxyPoolId: a.proxyPoolId,
        proxyPoolNodeId: a.proxyPoolNodeId, proxyViaRelay: a.proxyViaRelay, proxyRelayUrl: a.proxyRelayUrl,
        proxySkipSystemProxy: a.proxySkipSystemProxy,
      });
      const ok = result.ok && (!expected || result.usedProxy);
      const exit = [result.exitIp, result.exitLocation].filter(Boolean).join(" · ");
      notify(ok ? { message: "出口可用{0}", value: exit ? " · " + exit : "" } : "出口检查失败，已停止派发");
      await schedule("proxy", ok, a.uuid);
    } catch {
      notify("出口检查失败，请检查代理设置");
      await schedule("proxy", false, a.uuid);
    } finally { setCheckingProxy(""); }
  }
  // An explicit session shortcut selects its destination once, preserving later edits.
  useEffect(() => {
    if (!open || !entry || (!!lake && entry === consumed.current)) return;
    consumed.current = entry;
    setTarget("");
    setIncoming(entry.studio || "");
    setPage(entry.studio ? "创作台" : entry.history ? "任务记录" : "");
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
  useLayoutEffect(() => {
    if (lake && scroll.current) scroll.current.scrollTop = scrollTop.current;
  }, [open, page, team, accounts]);
  const platform =
    document.documentElement.dataset.platform ||
    (navigator.platform.startsWith("Win") ? "windows" : "macos");
  const compact = window.matchMedia("(max-width: 1050px)").matches;
  const detailTrigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!compact) showDrawer(false);
  }, [compact]);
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
      setGrant(undefined);
      setReview([]);
      setBatch(false);
      showDrawer(false);
      return;
    }
    const redraw = () => tick((v) => v + 1);
    window.addEventListener("resize", redraw);
    return () => {
      window.removeEventListener("resize", redraw);
    };
  }, [open]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(""), 3100);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!open || modal || grant) return;
    const key = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.defaultPrevented || document.querySelector('.team-dialog,dialog[open],[role="dialog"][data-state="open"]')) return;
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
  }, [open, modal, grant, drawer, query, demo, close, page]);
  if (!open && !lake && !studioReady) return null;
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
  if (lake && list && !accounts) visible.sort((a,b) => (b.message?.createdAtMs || 0) - (a.message?.createdAtMs || 0));
  const current = visible.find((r) => idOf(r) === selected) ?? visible[0];
  const ready = visible.filter((r) => eligible(r) && drafts[idOf(r)]?.trim());
  const running = rows.reduce((n, r) => n + Math.max(Number(executing(r.phase)),
    r.topics?.filter(t => t.message.status !== "waiting_approval").length ?? 0), queue.reservations.running);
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
  function closeDetail() {
    showDrawer(false);
    if (!compact) showDetail(false);
  }
  function toggleDetail(event: MouseEvent<HTMLButtonElement>) {
    if (activeDetail) return closeDetail();
    if (current) inspect(current, event.currentTarget);
  }
  function inspect(r: Job, trigger?: HTMLElement) {
    if (compact && !drawer) detailTrigger.current = trigger ?? null;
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
    notify({ message: "{0} 项已加入队列", value: ids.length });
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
        aria-label={tr("{0} 的任务", name(r))}
        maxLength={60000}
        value={drafts[id] ?? ""}
        placeholder={tr("给「{0}」分配任务…", name(r))}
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
      <time title={new Date(m.createdAtMs).toLocaleString(getLanguage())}>
        {r.phase === "running" ? (
          <>
            <Clock3 />
            <Elapsed since={m.createdAtMs}/>
          </>
        ) : (
          new Date(m.createdAtMs).toLocaleTimeString(getLanguage(), {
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
    if (lake && list && !accounts) return (
      <button key={a.uuid} className="mb-row lake-task" data-phase={phase} aria-pressed={!!activeDetail && r === current} onClick={e => inspect(r, e.currentTarget)}>
        <span className={art(r)} />
        <span className="lake-task-name"><strong>{draft || prompt || name(r)}</strong>
          <small>{draft || prompt ? name(r) + " · " : ""}{draft ? tr("草稿") : r.hold ? tr(r.hold) : !prompt ? quota(r) : r.message?.content || quota(r)}</small></span>
        <Status phase={phase}/>{stamp(r)}
      </button>
    );
    return (
      <button
        key={a.uuid}
        className="mb-row"
        data-phase={phase}
        aria-pressed={!!activeDetail && r === current}
        onClick={e => inspect(r, e.currentTarget)}
      >
        <span className="mb-cover">
          <span className={art(r)} />
          <span className="mb-id">
            <strong title={name(r)}>{name(r)}</strong>
            <small title={quota(r)}>
              {accounts ? a.groupName || tr("未分组") : quota(r)}
            </small>
          </span>
        </span>
        <span className="mb-summary">
          <span className="mb-line">
            <Status phase={phase} />
            {lake && !!r.topics?.length && <small>{text("活跃话题", "Active topics")} · {r.topics.length}</small>}
            {draft ? (
              <span className="mb-draft">
                <Pencil />
                {tr("草稿")}
              </span>
            ) : (
              stamp(r)
            )}
          </span>
          <span className="mb-task">
            {(r.hold && tr(r.hold)) || (accounts
              ? a.authState === "authenticated"
                ? tr("已登录") + " · " + quota(r)
                : tr("需要登录 Muse")
              : draft ||
                prompt ||
                (r.error && boardError(tBackend(r.error))) ||
                (phase === "disconnected"
                  ? tr("登录后即可分配任务")
                  : tr("等待分配任务")))}
          </span>
        </span>
        <ChevronRight className="mb-next" />
      </button>
    );
  }
  function inspector(r: Job) {
    const { account: a, phase, prompt, message: m, error } = r,
      id = a.uuid;
    const used = planUsage(a);
    const switches = [
      ["simple", tr("脚本模式 · 四种按钮")], ["browser", tr("使用浏览器")],
      ["web", tr("访问网页")], ["receive", tr("接收单个文件")],
    ] as const;
    const running = switches.filter(([kind]) => kind !== "simple" && a.museAutoApproval?.[kind]);
    return (
      <aside className="mb-detail" aria-label={tr("详情")} key={id}>
        <div className="mb-detail-head">
          {compact ? <Dialog.Title asChild><strong>{accounts ? tr("账号详情") : tr("任务详情")}</strong></Dialog.Title>
            : <strong>{accounts ? tr("账号详情") : tr("任务详情")}</strong>}
          <Button
            variant="icon"
            aria-label={tr("收起详情")}
            onClick={closeDetail}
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
            <span>{tr("账号额度")}</span>
            <span>{quota(r)}</span>
          </div>
          {used !== null && (
            <svg className="mb-meter" role="meter" aria-label={tr("账号已用额度")} aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} width="100%" height="5">
              <rect width={used + "%"} height="100%" />
            </svg>
          )}
          {a.quotaDetail?.planSubtext && <small>{quotaText(a.quotaDetail.planSubtext)}</small>}
          {!!a.videoQuotaCooldownUntilMs && <Cooldown until={a.videoQuotaCooldownUntilMs}/>}
          {r.hold && <strong role="status">{tr(r.hold)}</strong>}
          {!demo && phase === "review" && m && queue.policy.perAccount === 2 && !r.hold && (
            <section className="tc-schedule">
              <div className="mb-caption">{tr("独立话题")}</div>
              {m.pendingApproval?.provider === "muse" && m.pendingApproval.approvalId ? <>
                <small>{tr("原审批保持不变。新话题仅发送下方文字，回复与审批在任务中心查看。")}</small>
                <textarea aria-label={tr("独立话题任务")} rows={3} maxLength={60000} value={m.id === isolatedDraft.messageId ? isolatedDraft.text : ""} disabled={creatingTopic}
                  onChange={e => setIsolatedDraft({ messageId: m.id, text: e.target.value })} />
                <Button disabled={creatingTopic || queue.stopped || !!queue.warning || m.id !== isolatedDraft.messageId || !isolatedDraft.text.trim()}
                  onClick={() => sendIsolated(id, m.id)}>{tr("派发独立话题")}</Button>
              </> : <small>{tr("无法核对原审批，请先完成当前任务。")}</small>}
            </section>
          )}
          {r.topics?.filter(t => t.archived).map(t => <Button key={t.message.id} disabled={!!demo}
            onClick={async () => {
              try {
                const next = await invoke<ManagerSnapshot>("switch_direct_chat_topic", { providerId: "muse", uuid: id, topicId: t.topicId });
                queue.update(next);
                await visit(id, false);
              } catch (e) { notify(String(e)); }
            }}>{t.message.status === "waiting_approval" ? tr("切回待审批话题") : tr("切回进行中话题")} · {t.topicId.slice(-8)}</Button>)}
          {accounts && !demo && <section className="mb-account-schedule">
            <div className="mb-caption">{tr("工作台派发 · 协议发送")}</div>
            <label className="mb-account-field"><span>{tr("每账号话题上限")}</span><select aria-label={tr("每账号话题上限")} disabled={scheduling}
              value={queue.policy.perAccount} onChange={e => schedule("perAccount", Number(e.target.value))}>
              <option value={1}>{tr("1 · 串行")}</option><option value={2}>{tr("2 · 待审批时另开话题")}</option>
            </select></label>
            <small className="mb-account-help">{tr("网页仅供人工操作。接管会停止新派发，已发送的任务继续执行。")}</small>
            <div className="mb-account-actions">
              {queue.policy.modes[id] ? <Button disabled={scheduling} onClick={() => schedule("mode", "resume", id)}>
                {queue.policy.modes[id] === "paused" ? tr("恢复账号派发") : tr("退出接管并恢复派发")}</Button> : <>
                <Button disabled={scheduling} onClick={() => schedule("mode", "now", id)}>{tr("立即接管")}</Button>
                <Button disabled={scheduling} onClick={() => schedule("mode", "afterCurrent", id)}>{tr("当前任务结束后接管")}</Button>
                <Button disabled={scheduling} onClick={() => schedule("mode", "paused", id)}>{tr("暂停账号派发")}</Button>
              </>}
            </div>
            <div className="mb-account-network">
              <small>{a.proxyPoolId ? tr("代理池") : a.proxyViaRelay ? tr("中转代理") : a.proxyUrl ? tr("独立代理") : a.proxySkipSystemProxy ? tr("直连") : tr("系统网络")}</small>
              <div className="mb-account-tools">
                <Button disabled={scheduling || !!checkingProxy} onClick={() => checkProxy(r)}>
                  {checkingProxy === id ? tr("检查中…") : tr("检查出口")}</Button>
                <Button onClick={() => void invoke<ManagerSnapshot>("trigger_quota_sync").then(s => queue.update(s)).catch(e => notify(String(e)))}>{tr("刷新额度")}</Button>
              </div>
            </div>
          </section>}
          {accounts && (
            <>
              <div className="mb-meta">
                <span>{tr("登录状态")}</span>
                {a.authState === "authenticated" ? tr("已登录") : tr("需登录")}
              </div>
              <div className="mb-meta">
                <span>{tr("分组")}</span>
                {a.groupName || tr("未分组")}
              </div>
              <div className="mb-meta">
                <span>{tr("会话模式")}</span>
                {a.lightweightChat ? tr("轻量单聊") : tr("网页")}
              </div>
              {approval && (
                <div className="mb-approval-settings">
                  <div className="mb-approval-head">
                    <strong>{tr("自动审批")}</strong>
                    <span>{demo ? tr("本地模拟") : savingApproval ? tr("保存中…") : approvalEnabled(a.museAutoApproval) ? tr("后台运行已开启") : tr("仅此账号")}</span>
                  </div>
                  <div className="mb-approval-scope"><strong>{name(r)}</strong> · {approvalScope} {a.museAutoApproval?.mode !== "full" && scriptScope}</div>
                  {approvalRules && <ApprovalRules key={id} id={id} policy={a.museAutoApproval} save={approvalRules} disabled={savingApproval} />}
                  {a.museAutoApproval?.mode !== "full" && !a.museAutoApproval?.simple && running.length > 0 && <strong role="status">
                    {text("运行中的分项：", "Active rules: ")}{running.map(([, label]) => label).join(" / ")}
                  </strong>}
                  {switches.filter(([kind]) => a.museAutoApproval?.mode !== "full" && (!a.museAutoApproval?.simple || kind === "simple")).map(([kind, label]) => (
                    <label className="mb-approval-toggle" key={kind}>
                      <span>{label}</span>
                      <input
                        type="checkbox"
                        role="switch"
                        disabled={savingApproval}
                        checked={Boolean(a.museAutoApproval?.[kind])}
                        onChange={event => {
                          if (event.currentTarget.checked) setGrant({ id, account: name(r), kind, label });
                          else void saveApproval(id, kind, false);
                        }}
                      />
                    </label>
                  ))}
                  {readReview && approvalEnabled(a.museAutoApproval) && (
                    <ReviewStatus key={id} id={id} read={readReview} />
                  )}
                </div>
              )}
              {manage && (
                <Button onClick={() => manage(id)}>
                  <Settings2 />
                  {tr("账号设置")}
                </Button>
              )}
            </>
          )}
          <section>
            <div className="mb-caption">
              <FileText />
              {tr("任务内容")}{stamp(r)}
            </div>
            <p>{prompt || tr("暂无任务")}</p>
          </section>
          {(error || m || busy(phase)) && (
            <section>
              <div className="mb-caption">
                <MessageSquare />
                {error
                  ? tr("派发提示")
                  : phase === "queued"
                    ? tr("队列状态")
                    : tr("最新回复")}
                {m?.content && (
                  <Button
                    aria-label={tr("复制回复")}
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
                {(error && boardError(tBackend(error))) ||
                  m?.content ||
                  (m?.status === "cancelled" && tr("已取消")) ||
                  (m?.stageLabel && tr(tBackend(m.stageLabel))) ||
                  (phase === "queued"
                    ? tr("等待空闲并发位")
                    : phase === "review"
                      ? tr("请打开单聊确认审批")
                      : phase === "done"
                        ? tr("请在单聊中查看完整结果")
                        : tr("正在等待回复…"))}
              </p>
              {phase === "running" && (
                <div className="mb-stream">
                  <i />
                  <i />
                  <i />
                </div>
              )}
              {phase === "error" && eligible(r) && prompt && !drafts[id] && (
                <Button onClick={() => edit(id, originalTask(prompt))}>{tr("填入草稿")}</Button>
              )}
            </section>
          )}
        </div>
        <div className="mb-detail-end">
          {eligible(r) && !accounts && (
            <div className="mb-composer">
              {input(r)}
              <div>
                <small>{platform === "windows" ? "Ctrl" : "⌘"} {tr("↵ 核对")}</small>
                <Button
                  variant="primary"
                  aria-label={tr("核对当前任务")}
                  disabled={!drafts[id]?.trim() || !!queue.warning}
                  onClick={() => check([r])}
                >
                  <Send />
                </Button>
              </div>
            </div>
          )}
          {phase === "queued" ? (
            <div className="tc-schedule">
              <div className="tc-line">
                <small>{tr("队列第 {0} 位", queue.order.indexOf(id) + 1)}</small>
                <Button disabled={queue.order[0] === id} onClick={() => queue.prioritize(id)}>{tr("优先派发")}</Button>
                <Button onClick={() => retract(r)}>{tr("撤回")}</Button>
              </div>
              {queue.canRestore(id) && queue.originalText(id) != null && <select aria-label={tr("改派到其他账号草稿")} value=""
                onChange={e => {
                  const target = find(e.target.value);
                  if (!target || drafts[idOf(target)] || !queue.reassign(id, idOf(target))) return;
                  navigate(false);
                  inspect(target);
                  notify("已将原文转到目标草稿，请重新核对资料后派发");
                }}>
                <option value="" disabled>{tr("改派到其他账号草稿…")}</option>
                {rows.filter(t => eligible(t) && !drafts[idOf(t)]).map(t => <option key={idOf(t)} value={idOf(t)}>{name(t)}</option>)}
              </select>}
            </div>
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
              {accounts && a.authState === "authenticated" ? tr("打开 Muse 网页") : tr(action(r))}
              <ArrowUpRight />
            </Button>
          )}
        </div>
      </aside>
    );
  }
  const historyButton = lake && <Button onClick={() => {
    setTarget(""); setTeam(false); setAccounts(false); setPage(page === "任务记录" ? "" : "任务记录");
  }}><ListChecks/>{tr(page === "任务记录" ? "任务工作台" : "任务记录")}</Button>;
  const queueControls = (
      <footer className="mb-footer">
        <Layers3 />
        <strong>{tr("任务队列")}</strong>
        <span>{queue.stopped ? tr("已暂停") : running + " " + tr("运行中")}</span>
        {!!approvals.length && (
          <Button variant="link" title={tr("查看等待审批的单聊，等待期间不占并发名额")}
            aria-label={approvals.length + " " + tr("待审批")}
            onClick={() => {
              navigate(false);
              setFilter(lake ? "待审批" : "待处理");
              inspect(approvals[0]);
            }}>
            <span>{approvals.length} {tr("待审批")}</span>
            <span className="mb-review-short">{approvals.length} {getLanguage() === "en" ? "Review" : "待审批"}</span>
          </Button>
        )}
        <span>{queue.count} {tr("排队")}</span>
        <Button
          variant="icon"
          disabled={!!queue.warning || scheduling}
          aria-label={queue.stopped ? tr("继续派发") : tr("暂停派发")}
          title={
            queue.stopped ? tr("继续派发") : tr("暂停后续派发，已发送任务继续执行")
          }
          onClick={() => schedule("paused", !queue.stopped)}
        >
          {queue.stopped ? <Play /> : <Pause />}
        </Button>
        <label title={tr("仅限制新派发。审批通过后原任务可恢复，运行数可能暂时超过上限。")}>
          <span>{tr("并发上限")}</span>
          <select
            aria-label={tr("并发上限")}
            value={queue.max}
            disabled={scheduling}
            onChange={(ev) => schedule("limit", Number(ev.target.value))}
          >
            {Array.from({ length: 10 }, (_, i) => (
              <option key={i}>{i + 1}</option>
            ))}
          </select>
        </label>
      </footer>
  );
  return (
    <>
    {lake && <LakeShell host={lake} page={lake.mode === "settings" ? "应用设置" : !open ? "会话中心" : page || (team ? "团队中心" : accounts ? "账号管理" : "任务工作台")}
      platform={platform} windowAction={windowAction} rows={rows} phaseLabel={phase => tr(phases[phase][0])} version={updateLabel} locked={modal || practice}
      controls={queueControls} queueLabel={queue.stopped ? tr("已暂停") : running + " " + tr("运行中")}
      dark={dark} toggleTheme={() => theme?.(!dark)} go={(to, id) => {
        if (to === "会话中心") {
          if (id && find(id)) void visit(id).catch(e => window.alert(boardError(String(e))));
          else close();
          return;
        }
        if (to === "应用设置") return settings?.();
        if (to === "检查更新") return updates?.();
        if (!open) lake.openBoard();
        if (to === "任务工作台" || to === "账号管理") {
          if (id) {
            navigate(false);
            const row = find(id);
            if (row) inspect(row);
          } else {
            setAccounts(to === "账号管理"); setPage(""); setTeam(false);
          }
        } else {
          setTarget(id || ""); setTeam(to === "团队中心"); setPage(to === "团队中心" ? "" : to); showDrawer(false);
        }
      }}/>}
    {/* Keep the single queue owner alive while the user checks chat or picks assets. */}
    {(open || studioReady) && <div hidden={!open}
      className={!open ? "" :
        "mb-panel" +
        (collapsed ? " folded" : "") +
        (activeDetail ? " showing" : "") +
        (demo ? " demo" : "")
      }
    >
      {open && !lake && <><nav className="mb-nav" aria-label={tr("主导航")}>
        <div className="mb-brand" onMouseDown={drag}>
          <img src={logo} alt="" />
          <b>Muse Board</b>
        </div>
        <div className="mb-links">
          <Button
            variant="link"
            aria-label={tr("任务工作台")}
            aria-pressed={!page && !team && !accounts}
            onClick={() => navigate(false)}
          >
            <LayoutGrid />
            <span>{tr("任务工作台")}</span>
          </Button>
          <Button
            variant="link"
            aria-label={tr("账号管理")}
            aria-pressed={!page && !team && accounts}
            onClick={() => navigate(true)}
          >
            <UsersRound />
            <span>{tr("账号管理")}</span>
          </Button>
          {!demo && <Button variant="link" aria-label={tr("团队中心")} aria-pressed={!page && team}
            onClick={() => { reset(); setTeam(true); showDrawer(false); }}>
            <BookOpen /><span>{tr("团队中心")}</span>
          </Button>}
          {!demo && ([
            ["员工", Contact], ["任务记录", ListChecks], ["创作台", Clapperboard], ["素材库", Archive], ["外部接入", KeyRound],
          ] as const).map(([name, Icon]) => (
            <Button key={name} variant="link" aria-label={tr(name)} aria-pressed={page === name}
              onClick={() => { setPage(name); setTeam(false); showDrawer(false); }}>
              <Icon/><span>{tr(name)}</span>
            </Button>
          ))}
          {demo && (
            <Button
              variant="link"
              aria-label={tr("五账号试跑")}
              onClick={() => {
                demo();
                navigate(false);
                setBatch(true);
              }}
            >
              <Play />
              <span>{tr("五账号试跑")}</span>
            </Button>
          )}
          {!demo && (
            <Button variant="link" aria-label={tr("会话中心")} onClick={close}>
              <MessageSquare />
              <span>{tr("会话中心")}</span>
            </Button>
          )}
        </div>
        <div className="mb-subtitle">
          <span>{tr("Muse 账号 ·")} {rows.length}</span>
          <Button variant="icon" aria-label={tr("添加账号")} onClick={add}>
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
              <i className={"is-" + r.phase} aria-label={tr(phases[r.phase][0])} />
            </Button>
          ))}
        </div>
        <div className="mb-bottom">
          {demo && <small title={tr("本地模拟，不连接 Muse")}>{tr("离线演示")}</small>}
          {updates && (
            <Button variant="link" aria-label={tr("检查更新")} title={tr(updateLabel || "检查更新")} onClick={updates}>
              <RefreshCw />
              <span>{tr(updateLabel || "检查更新")}</span>
              {updateLabel && <i className="mb-release-dot" />}
            </Button>
          )}
          {settings && (
            <Button variant="link" aria-label={tr("应用设置")} onClick={settings}>
              <Settings2 />
              <span>{tr("应用设置")}</span>
            </Button>
          )}
          <Button
            variant="link"
            aria-label={dark ? tr("浅色模式") : tr("深色模式")}
            onClick={() => {
              theme?.(!dark);
              tick((v) => v + 1);
            }}
          >
            {dark ? <Sun /> : <Moon />}
            <span>{dark ? tr("浅色模式") : tr("深色模式")}</span>
          </Button>
        </div>
      </nav>
      <header className="mb-top" onMouseDown={drag}>
        <Button
          variant="icon"
          aria-label={tr("切换侧栏")}
          onClick={() => collapse(!collapsed)}
        >
          <PanelLeft />
        </Button>
        {!demo && <label className="mb-mobile-nav">
          <PanelLeft />
          <select aria-label={tr("主导航")} value={page || (team ? "团队中心" : accounts ? "账号管理" : "任务工作台")}
            onChange={event => {
              const name = event.target.value;
              if (name === "会话中心") return close();
              if (name === "应用设置") return settings?.();
              if (name === "检查更新") return updates?.();
              if (name === "theme") { theme?.(!dark); tick(v => v + 1); return; }
              navigate(name === "账号管理");
              if (name === "团队中心") setTeam(true);
              else if (name !== "任务工作台" && name !== "账号管理") setPage(name);
            }}>
            {["任务工作台", "账号管理", "团队中心", "员工", "任务记录", "创作台", "素材库", "外部接入", "会话中心"].map(name =>
              <option key={name} value={name}>{tr(name)}</option>)}
            {settings && <option value="应用设置">{tr("应用设置")}</option>}
            {updates && <option value="检查更新">{tr("检查更新")}</option>}
            {theme && <option value="theme">{tr(dark ? "浅色模式" : "深色模式")}</option>}
          </select>
        </label>}
        <div className="mb-crumb">
          {tr("工作空间")}
          <ChevronRight />
          <strong>{tr(page) || (team ? tr("团队中心") : accounts ? tr("账号管理") : tr("任务工作台"))}</strong>
        </div>
        {page ? <div style={{flex:1}} /> : <label className="mb-search">
          <Search />
          <input
            ref={search}
            placeholder={team ? tr("搜索当前资料") : tr("搜索账号或任务")}
            aria-label={team ? tr("搜索当前资料") : tr("搜索账号或任务")}
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
          />
          {query ? (
            <Button
              variant="icon"
              aria-label={tr("清空搜索")}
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
          aria-label={tr("刷新状态")}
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
          aria-label={tr("切换详情")}
          aria-pressed={!!activeDetail}
          disabled={!current || team || !!page}
          onClick={toggleDetail}
        >
          <PanelRight />
        </Button>
        {windowAction && platform === "windows" && (
          <div className="mb-win">
            <Button
              variant="icon"
              aria-label={tr("最小化")}
              onClick={() => windowAction?.("minimize")}
            >
              <Minus />
            </Button>
            <Button
              variant="icon"
              aria-label={tr("最大化或还原")}
              onClick={() => windowAction?.("toggle_maximize")}
            >
              <Square />
            </Button>
            <Button
              variant="icon"
              aria-label={tr("关闭窗口")}
              onClick={() => windowAction?.("close")}
            >
              <X />
            </Button>
          </div>
        )}
      </header></>}
      {(inStudio || studioReady) && <Studio visible={inStudio} lake={!!lake} reference={incoming}
        consumed={() => setIncoming("")} accounts={rows.map(r => r.account)}/>}
      {open && !inStudio && <>
      {page === "员工" ? <Employees openTeam={lake ? id => { select(id); findLibrary(""); setPage(""); setTeam(true); } : undefined} key={target} initialId={target} accounts={rows.map(r => r.account)} dispatch={async (employeeId, prompt, revision, autonomous) => {
        const requestId = crypto.getRandomValues(new Uint32Array(4)).join("-");
        await invoke("board_workspace", {action: "task_create", args: {employeeId, prompt, revision, requestId, autonomous}});
      }}/> : page === "任务记录" ? <TaskCenter key={target} initialId={target} back={historyButton}/> : page === "外部接入" ? <AgentAccess configure={lake ? () => lake.configure("mcp") : undefined}/> : page === "素材库" ? <Assets create={lake ? id => { setIncoming(id); setPage("创作台"); } : undefined} key={target} initialId={target}/> : team ? <Team queue={queue} rows={rows} selected={selected} select={select} query={lake ? teamQuery : query} search={lake ? findLibrary : undefined} clear={lake ? () => findLibrary("") : reset} notify={notify} add={add} /> :
      <main className="mb-main">
        <div className="mb-heading">
          <h1>{accounts ? tr("账号管理") : tr("任务工作台")}</h1>
          {lake && <div className="lake-tools">
            {accounts && <Button onClick={()=>lake.configure("network")}>{text("网络设置","Network")}</Button>}
            {historyButton}
            <Button variant="icon" aria-label={tr("刷新状态")} disabled={refreshing} onClick={async () => {
              refresh(true); try { await queue.refresh(); } finally { refresh(false); }
            }}><RefreshCw className={refreshing ? "mb-spin" : ""}/></Button>
            <Button variant="icon" aria-label={tr("切换详情")} disabled={!current} aria-pressed={!!activeDetail} onClick={toggleDetail}><PanelRight/></Button>
          </div>}
          {!!rows.length &&
            (accounts ? (
              <Button variant="primary" onClick={add}>
                <Plus />
                {tr("添加账号")}
              </Button>
            ) : (
              <Button variant="primary" onClick={() => setBatch(true)}>
                <Plus />
                {tr("新建任务")}{ready.length ? " · " + ready.length : ""}
              </Button>
            ))}
        </div>
        {!!rows.length && (
          <div className="mb-toolbar">
            {accounts ? (
              <span>
                {tr("{0} 个账号 · {1} 个已登录", rows.length,
                  rows.filter((r) => r.account.authState === "authenticated").length)}
              </span>
            ) : (
              <Tabs.Root
                value={filter}
                onValueChange={(f) => {
                  setFilter(f);
                  scroll.current?.scrollTo(0, 0);
                }}
              >
                <Tabs.List aria-label={tr("任务状态")}>
                  {(lake ? ["全部","进行中","待审批","排队中","异常","已回复"] : filters).map((f) => (
                    <Tabs.Trigger key={f} value={f}>
                      {tr(f)}
                      <b>{rows.filter((r) => matches(r, f)).length}</b>
                    </Tabs.Trigger>
                  ))}
                </Tabs.List>
              </Tabs.Root>
            )}
            {lake && <label className="lake-local"><Search/><input type="search" aria-label={tr("搜索账号或任务")} placeholder={text("筛选","Filter")} value={query} onChange={e => setQuery(e.target.value)}/></label>}
            <div className="mb-switch">
              <Button
                variant="icon"
                aria-label={lake && !accounts ? text("账号视图","Account view") : tr("网格视图")}
                aria-pressed={!list}
                onClick={() => { setList(false); if (lake) remember("view","cards"); }}
              >
                <LayoutGrid />
              </Button>
              <Button
                variant="icon"
                aria-label={lake && !accounts ? text("任务视图","Task view") : tr("列表视图")}
                aria-pressed={list}
                onClick={() => { setList(true); if (lake) remember("view","tasks"); }}
              >
                <List />
              </Button>
            </div>
          </div>
        )}
        <div className="mb-scroll" ref={scroll} onScroll={e => {scrollTop.current = e.currentTarget.scrollTop;}}>
          {!demo && !accounts && <GettingStarted firstUse={firstUse} empty={!rows.length} add={add}
            signedIn={rows.some(r => r.account.authState === "authenticated")}
            login={() => go(rows[0])} create={() => { reset(); setBatch(true); }}
            visit={to=>{setTarget(""); setPage(to);}} />}
          {visible.length ? (
            <div className={list ? "mb-list" : "mb-grid"}>
              {visible.map(card)}
              {!query && filter === "全部" && (
                <button type="button" className="mb-add" onClick={add}>
                  <Plus />
                  {tr("添加 Muse 账号")}
                </button>
              )}
            </div>
          ) : (
            <div className="mb-empty">
              {rows.length ? (
                <>
                  <Search />
                  <strong>{tr("没有匹配的账号")}</strong>
                  <Button onClick={reset}>{tr("显示全部")}</Button>
                </>
              ) : (
                <>
                  <div className="mb-panorama" />
                  <strong>{tr("添加第一个 Muse 账号")}</strong>
                  <p>{tr("逐个登录你的账号，再为每个账号分配独立任务。")}</p>
                  <Button variant="primary" onClick={add}>
                    <Plus />
                    {tr("添加 Muse 账号")}
                  </Button>
                  {lake && <Button onClick={()=>setPractice(true)}>{text("离线体验", "Offline tour")}</Button>}
                </>
              )}
            </div>
          )}
        </div>
      </main>}
      {activeDetail && (compact ? (
        <Dialog.Root open onOpenChange={value => { if (!value) closeDetail(); }}>
          <Dialog.Overlay className="mb-scrim" />
          <Dialog.Content asChild aria-describedby={undefined} onCloseAutoFocus={event => {
            event.preventDefault();
            const trigger = detailTrigger.current;
            detailTrigger.current = null;
            if (trigger?.isConnected) trigger.focus();
            else scroll.current?.querySelector<HTMLElement>('.mb-row[aria-pressed="true"], .mb-row')?.focus();
          }}>
            {inspector(current)}
          </Dialog.Content>
        </Dialog.Root>
      ) : inspector(current))}
      {grant && <Dialog.Root open onOpenChange={() => setGrant(undefined)}>
        <Dialog.Overlay className="mb-shade" />
        <Dialog.Content className="mb-dialog team-dialog">
          <Dialog.Title>{grant.account} · {grant.label}</Dialog.Title>
          <Dialog.Description>{approvalScope} {grant.kind === "simple" && scriptScope}
            {text("已提交的请求无法撤回。", "Submitted requests cannot be undone.")}</Dialog.Description>
          <footer>
            <Dialog.Close asChild><Button>{tr("取消")}</Button></Dialog.Close>
            <Button variant="primary" onClick={() => {
              setGrant(undefined);
              void saveApproval(grant.id, grant.kind, true);
            }}>{text("确认开启", "Confirm and enable")}</Button>
          </footer>
        </Dialog.Content>
      </Dialog.Root>}
      {practice && lake && <Dialog.Root open onOpenChange={()=>setPractice(false)}>
        <Dialog.Overlay className="mb-shade"/><Dialog.Content className="mb-dialog team-dialog">
          <Dialog.Title>{text("离线体验", "Offline tour")}</Dialog.Title>
          <Dialog.Description>{text("本机模拟，不连接 Muse，也不会保存任务。", "Local simulation. No connection or saved tasks.")}</Dialog.Description>
          <Practice/>
          <Dialog.Close asChild><Button>{text("退出体验","Exit tour")}</Button></Dialog.Close>
        </Dialog.Content></Dialog.Root>}
      </>}
      {open && (!lake || !inStudio) && <>
      {!lake && queueControls}
      {(queue.warning || notice) && (
        <div className="mb-toast" role="status">
          {tr(queue.warning) || (typeof notice === "string"
            ? boardError(tBackend(notice)) : tr(notice.message, notice.value))}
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
                ? review.length === 1 ? tr("核对 1 个账号的任务") : tr("核对 {0} 个账号的任务", review.length)
                : tr("新建任务")}
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="icon" aria-label={tr("关闭任务编辑")}>
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <Dialog.Description>
            {confirming
              ? tr("任务和勾选的资料将发到各自的当前轻量单聊，沿用已有上下文。")
              : tr("为当前筛选范围内的账号分别填写任务，留空的账号会跳过。")}
          </Dialog.Description>
          {confirming && reviewAlert && <p role="alert">{tr(reviewAlert)}</p>}
          <div className="mb-fields" key={confirming ? "confirm" : "edit"}>
            {lake && !confirming && <section className="lake-fill">
              <textarea maxLength={60000} placeholder={text("统一填写，已有草稿不会被覆盖", "Shared prompt · existing drafts are kept")} value={sharedText} onChange={e => fill(e.target.value)}/>
              <Button disabled={!sharedText.trim() || !visible.some(r => eligible(r) && !drafts[idOf(r)])} onClick={() => {
                for (const r of visible) if (eligible(r) && !drafts[idOf(r)]) edit(idOf(r),sharedText);
                fill("");
              }}>{text("填入空白任务", "Fill empty prompts")}</Button>
            </section>}
            {lake && confirming && batch && visible.some(r => !review.includes(idOf(r))) && <section>
              <strong>{text("本次跳过", "Skipped")}</strong>
              {visible.filter(r => !review.includes(idOf(r))).map(r => <p key={idOf(r)}>{name(r)} · {eligible(r) ? text("未填写任务", "No prompt") : tr(r.hold || phases[r.phase][0])}</p>)}
            </section>}
            {confirming
              ? review.map((id) => (
                  <section key={id}>
                    <strong>{find(id)?.account.alias || tr("账号已移除")}</strong>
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
            {!visible.length && <p>{tr("当前没有匹配的账号，请返回修改筛选条件。")}</p>}
          </div>
          <div className="mb-dialog-end">
            <small>
              {tr(queue.warning) ||
                (confirming && !valid
                  ? tr("账号或对话已变化，请返回检查。")
                  : queue.stopped
                    ? tr("队列已暂停，恢复后派发")
                    : !confirming && !visible.some(eligible)
                      ? tr("当前没有可派发的账号")
                      : tr("并发上限") + " " + queue.max)}
            </small>
            {confirming ? (
              <>
                <Button onClick={() => setReview([])}>{tr("返回修改")}</Button>
                <Button
                  variant="primary"
                  disabled={verifying || !valid || !prepared || !!queue.warning}
                  onClick={() => setVerifying(true)}
                >
                  <Check />
                  {verifying ? tr("正在复核资料…") : tr("确认派发")}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                disabled={!ready.length || !!queue.warning}
                onClick={() => check(ready)}
              >
                <ListTodo />
                {tr("核对任务")} ({ready.length})
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </>}
    </div>}
    </>
  );
}
