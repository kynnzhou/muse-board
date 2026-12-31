import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Archive, Bell, BookOpen, ChevronLeft, ChevronRight, Clapperboard, History, KeyRound,
  Layers3, LayoutDashboard, MessageSquare, Minus, Moon, PanelLeft, RefreshCw, Search,
  Settings2, Square, Sun, UsersRound, Contact, X, Menu, Pin, Plus } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { tr } from "./boardMessages";
import { text } from "./productionLanguage";
import type { Job } from "./queue";
import logo from "./art/mark.png";
import { arrive } from "./lakeMotion";
import "./lake.css";

export type LakeHost = {
  mode: "chat" | "board" | "settings" | "blocked";
  openBoard(): void;
  configure(tab: "network" | "mcp"): void;
  overlay(visible: boolean): void;
  command(): void;
};
export const preference = (key: string) => {
  try { return localStorage.getItem("muse.board." + key); } catch { return null; }
};
export function remember(key: string, value: string) {
  try { localStorage.setItem("muse.board." + key, value); } catch { /* Session only. */ }
}
const options = [
  ["motion", "动效", "Motion", [["full", "完整", "Full"], ["simple", "简洁", "Simple"], ["off", "关闭", "Off"]]],
  ["surface", "透明效果", "Transparency", [["glass", "标准", "Standard"], ["solid", "减少透明度", "Reduce"]]],
] as const;
export function applyLakeOptions() {
  for (const [key,,,choices] of options) {
    const value = preference(key);
    document.documentElement.setAttribute("data-lake-" + key, choices.find(([id]) => id === value)?.[0] ?? choices[0][0]);
  }
}
export function lakeOptionsHtml() {
  return options.map(([key,zh,en,choices]) => {
    const current = document.documentElement.getAttribute("data-lake-" + key);
    return '<div class="appearance-section"><div class="appearance-row-head"><div class="appearance-title">' + text(zh,en) +
      '</div><div class="appearance-seg" role="group" aria-label="' + text(zh,en) + '">' + choices.map(([id,cn,us]) =>
        '<button type="button" class="appearance-seg-btn ' + (id === current ? 'active' : '') + '" data-lake-option="' + key + '" value="' + id + '" aria-pressed="' + (id === current) + '">' + text(cn,us) + '</button>'
      ).join('') + '</div></div></div>';
  }).join('');
}
const primary = [["任务工作台", LayoutDashboard], ["会话中心", MessageSquare], ["创作台", Clapperboard], ["素材库", Archive]] as const;
const manage = [["员工", Contact], ["团队中心", BookOpen], ["账号管理", UsersRound], ["外部接入", KeyRound]] as const;
const pages = [...primary, ...manage, ["任务记录", History], ["应用设置", Settings2]] as const;
const name = (r: Job) => r.account.alias || "Muse";
type Result = { page: string; id: string; title: string; status?: string };
async function index(action: string, page: string): Promise<Result[]> {
  const list = await invoke<{ id: string; name?: string; prompt?: string; code?: string; status?: string; trashedAtMs?: number }[]>("board_workspace", { action, args: action === "asset_list" ? { trashed: false } : {} });
  return (list || []).filter(item => !item.trashedAtMs).map(item => ({ page, id: item.id, status: item.status,
    title: [item.code, item.name || item.prompt].filter(Boolean).join(" · ") || item.id }));
}
export function LakeShell({ host, page, rows, phaseLabel, go, controls, queueLabel, version, dark, toggleTheme, windowAction, platform, locked }: {
  phaseLabel(phase: Job["phase"]): string;
  host: LakeHost; page: string; rows: Job[]; go: (page: string, id?: string) => void;
  controls: ReactNode; queueLabel: string; version?: string; dark: boolean; toggleTheme(): void;
  windowAction?: (action: string) => void; platform: string; locked: boolean;
}) {
  const [small, collapse] = useState(() => preference("collapsed") === "1");
  const [pins, pin] = useState(() => (preference("pins") || "").split(",").filter(Boolean));
  const [panel, show] = useState("");
  const [query, search] = useState("");
  const [results, setResults] = useState<Result[]>([]);
  const [loading, setLoading] = useState(false);
  const [partial, setPartial] = useState(false);
  const [retry, reload] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [history, setHistory] = useState({ stack: [page], at: 0 });
  const {stack, at} = history;
  const previous = useRef<HTMLElement | null>(null);
  const direction = useRef(1);
  const lastPage = useRef("");
  useLayoutEffect(() => {
    if (host.mode === "blocked" || lastPage.current === page) return;
    const active = document.querySelector<HTMLElement>(".lake-shell > nav [aria-current]");
    if (previous.current && active && previous.current !== active) {
      const dy = previous.current.getBoundingClientRect().top - active.getBoundingClientRect().top;
      arrive(active.querySelector(".lake-indicator"), "translateY(" + dy + "px)", 180);
    }
    previous.current = active;
    const content = document.querySelector(host.mode === "settings" ? ".settings-content-col" : host.mode === "chat" ? ".wx-workspace-body:not(:has(.wx-stage-webview))" : ".mb-panel > .mb-main");
    if (!lastPage.current) {
      arrive(document.querySelector(".lake-brand"), "translateY(-5px)", 420);
      arrive(content, "translateY(8px)", 420);
    } else arrive(content, "translateX(" + direction.current * 10 + "px)", 200);
    direction.current = 1;
    lastPage.current = page;
  }, [page, host.mode]);
  const blocked = locked || host.mode === "blocked";
  const settings = host.mode === "settings";
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-lake-folded", small);
    window.dispatchEvent(new Event("lake-layout"));
    return () => document.documentElement.removeAttribute("data-lake-folded");
  }, [small]);
  useLayoutEffect(() => {
    if (blocked || settings) return;
    setHistory(prev => {
      if (prev.stack[prev.at] === page) return prev;
      const stack = [...prev.stack.slice(0, prev.at + 1), page].slice(-50);
      return {stack, at: stack.length - 1};
    });
  }, [page, blocked, settings]);
  function jump(to: number) {
    if (!stack[to]) return;
    direction.current = to < at ? -1 : 1;
    setHistory({stack, at: to});
    go(stack[to]);
  }
  function open(value: string) {
    search(""); setResults([]); setPartial(false); setLoading(value === "search" || value === "alerts"); show(value);
  }
  function navigate(to: string, id?: string) {
    show(""); go(to, id);
  }
  useEffect(() => {
    if (blocked || settings) { show(""); return; }
    function key(e: KeyboardEvent) {
      if (e.isComposing || e.defaultPrevented || document.querySelector('.team-dialog, .mb-dialog, dialog[open]:not(.lake-pop), [role="dialog"][data-state="open"]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault(); e.stopImmediatePropagation(); open("search");
      } else if (panel && e.key === "Escape") {
        e.preventDefault(); e.stopImmediatePropagation(); show("");
      }
    }
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [panel, blocked, settings]);
  // A native child WebView is above DOM overlays. Use the desktop visibility protocol too.
  useLayoutEffect(() => {
    if (!panel) return;
    const node = dialog.current!;
    host.overlay(true); node.showModal(); input.current?.focus();
    arrive(node, "translateY(-8px) scale(.985)");
    return () => { node.close(); host.overlay(false); };
  }, [panel]);
  useEffect(() => {
    if (panel !== "search" && panel !== "alerts") return;
    let live = true;
    const calls = [index("task_list", "任务记录")];
    if (panel === "search") calls.push(index("employee_list", "员工"), index("asset_list", "素材库"));
    void Promise.allSettled(calls).then(list => {
      if (!live) return;
      setLoading(false);
      setPartial(list.some(r => r.status === "rejected"));
      setResults(list.flatMap(r => r.status === "fulfilled" ? r.value : []));
    });
    return () => { live = false; };
  }, [panel, retry]);
  const term = query.trim().toLowerCase();
  const match = (value: string) => value.toLowerCase().includes(term);
  const alerts = rows.filter(r => ["review", "error", "done"].includes(r.phase));
  const notifications = results.filter(r => ["waiting_approval","failed","done","needs_review"].includes(r.status || ""));
  const selected = page === "任务记录" ? "任务工作台" : page;
  const links = (items: typeof primary | typeof manage) => items.map(([key, Icon]) =>
    <button key={key} title={tr(key)} aria-label={tr(key)} aria-current={selected === key ? "page" : undefined} onClick={() => navigate(key)}>
      {selected === key && <i className="lake-indicator"/>}<Icon/><span>{key === "任务工作台" ? text("工作台","Board") : key === "会话中心" ? text("会话","Chats") : tr(key)}</span>
    </button>);
  const pinned = pins.flatMap(id => rows.filter(r => r.account.uuid === id));
  const shortcuts = [...pinned, ...rows.filter(r => !pinned.includes(r))].slice(0, 3);
  const side = <>
    {links(primary)}<small>{text("协作与管理","Workspace")}</small>{links(manage)}
    <div className="lake-push"/>
    {!!rows.length && <><button className="lake-pin" title={text("常用账号","Quick accounts")} onClick={() => open("pins")}><Pin/><span>{text("常用账号","Quick accounts")}</span><Plus/></button>
      {shortcuts.map(r => {
        const label = name(r) + " · " + phaseLabel(r.phase);
        return <button key={r.account.uuid} title={label} aria-label={label} onClick={() => navigate("会话中心",r.account.uuid)}>
          <i className={"mb-art art-" + rows.indexOf(r)%6}/><span>{name(r)}</span><i className={"lake-dot is-"+r.phase}/></button>;
      })}</>}
    <div className="lake-bottom">
      <button title={tr("应用设置")} aria-label={tr("应用设置")} aria-current={settings?"page":undefined} onClick={() => navigate("应用设置")}>{settings && <i className="lake-indicator"/>}<Settings2/><span>{text("设置","Settings")}</span></button>
      <button title={tr(version || "检查更新")} aria-label={tr("检查更新")} onClick={() => navigate("检查更新")}><RefreshCw/>{version && <i className="mb-release-dot"/>}</button>
    </div>
  </>;
  const title = panel === "queue" ? tr("任务队列") : panel === "alerts" ? text("通知","Notifications") : panel === "pins" ? text("固定常用账号 · 最多 3 个","Pin up to three accounts") : panel === "menu" ? tr("主导航") : text("搜索任务、会话、员工、素材…","Search tasks, chats, employees, assets…");
  const result = (key: string, id: string, title: string, label = tr(key)) => <button key={key+id} onClick={() => navigate(key,id)}><span>{title}</span><small>{label}</small></button>;
  return <div className="lake-shell" inert={blocked}>
    <header className="lake-top" onMouseDown={e => {
      if (e.button === 0 && !(e.target as HTMLElement).closest("button")) windowAction?.(e.detail === 2 ? "toggle_maximize" : "start_dragging");
    }}>
      <div className="lake-brand"><img src={logo} alt=""/><b>Muse Board</b></div>
      <div className="lake-actions" inert={settings}>
        <button title={tr("切换侧栏")} aria-label={tr("切换侧栏")} onClick={() => {
          if (matchMedia("(max-width: 1120px)").matches) return open("menu");
          remember("collapsed",small?"0":"1"); collapse(!small);
        }}><PanelLeft className="lake-fold"/><Menu className="lake-menu"/></button>
        <button className="lake-back" title={text("后退","Back")} disabled={!at} onClick={() => jump(at-1)}><ChevronLeft/></button>
        <button className="lake-forward" title={text("前进","Forward")} disabled={at+1>=stack.length} onClick={() => jump(at+1)}><ChevronRight/></button>
        <button className="lake-search" title={text("全局搜索","Search")} onClick={() => open("search")}><Search/><span>{text("搜索任务、会话和素材","Search tasks, chats, assets")}</span><kbd>{platform === "macos" ? "⌘ K" : "Ctrl K"}</kbd></button>
        <button title={tr("任务队列")} onClick={() => open("queue")}><Layers3/><span key={queueLabel} aria-live="polite" className="lake-count">{queueLabel}</span></button>
        <button title={text("通知","Notifications")} onClick={() => open("alerts")}><Bell/>{alerts.some(r => r.phase !== "done") && <i className="mb-release-dot"/>}</button>
        <button title={tr(dark ? "浅色模式" : "深色模式")} onClick={toggleTheme}>{dark?<Sun/>:<Moon/>}</button>
      </div>
      {platform === "windows" && <div className="lake-windows">{([["minimize", "最小化", Minus],["toggle_maximize","最大化或还原",Square],["close","关闭窗口",X]] as const).map(([action,label,Icon]) =>
        <button key={action} title={tr(label)} onClick={() => windowAction?.(action)}><Icon/></button>)}</div>}
    </header>
    <nav inert={settings} aria-label={tr("主导航")}>{side}</nav>
    <dialog className="lake-pop" ref={dialog} onKeyDown={e=>{
      if (panel !== "search" || e.nativeEvent.isComposing || !["ArrowUp","ArrowDown"].includes(e.key)) return;
      const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(".lake-results button"));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (index === -1 && document.activeElement !== input.current) return;
      e.preventDefault();
      const next = index + (e.key === "ArrowDown" ? 1 : -1);
      (buttons[next] || input.current)?.focus();
    }} aria-label={title} onCancel={() => show("")} onClick={e => {if (e.target === e.currentTarget) show("");}}>
      <div><header><strong>{title}</strong><button aria-label={text("关闭","Close")} onClick={() => show("")}><X/></button></header>
        {panel === "menu" && <section className="lake-links">{side}</section>}
        {panel === "queue" && <><div onClick={e => {if ((e.target as Element).closest(".mb-link")) show("");}}>{controls}</div>{rows.filter(r => ["queued","running","sending","review","error"].includes(r.phase)).map(r => result("任务工作台",r.account.uuid,name(r),tr(({queued:"排队中",running:"生成中",sending:"派发中",review:"待审批",error:"异常"} as Record<string,string>)[r.phase])))}<button onClick={() => navigate("任务记录")}><History/>{tr("任务记录")}</button></>}
        {panel === "pins" && rows.map(r => {
          const id = r.account.uuid, active = pins.includes(id);
          return <button key={id} aria-pressed={active} disabled={!active && pinned.length >= 3} onClick={() => {
            const next = pinned.map(p => p.account.uuid).filter(v => v !== id);
            if (!active) next.push(id);
            pin(next); remember("pins",next.join(","));
          }}><Pin/>{name(r)}</button>;
        })}
        {panel === "search" && <><input ref={input} type="search" placeholder={title} value={query} onChange={e=>search(e.target.value)} onKeyDown={e=>{
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            dialog.current?.querySelector<HTMLButtonElement>(".lake-results button")?.click();
          }
        }}/><div className="lake-results">
          {pages.filter(([key])=>match(tr(key))).map(([key, Icon])=><button key={key} onClick={() => navigate(key)}><Icon/>{tr(key)}</button>)}
          {rows.filter(r => match(name(r))).map(r => result("会话中心",r.account.uuid,name(r)))}
          {term && rows.filter(r => match(r.prompt)).map(r => result("任务工作台",r.account.uuid,r.prompt))}
          {results.filter(r => match(r.title)).slice(0,60).map(r => result(r.page,r.id,r.title))}
          {!loading && <p className="lake-no-match" role="status">{text("没有匹配的结果","No matching results")}</p>}
        </div><button onClick={() => {show(""); host.command();}}><Search/>{text("更多命令与群聊","More commands and groups")}</button></>}
        {panel === "alerts" && <>{alerts.map(r => result("任务工作台",r.account.uuid,name(r)+" · "+r.prompt,tr(r.phase === "review" ? "待审批" : r.phase === "error" ? "异常" : "已回复")))}
          {notifications.slice(0,60).map(r => result(r.page,r.id,r.title,tr(r.status === "waiting_approval" ? "待审批" : r.status === "failed" ? "异常" : r.status === "done" ? "已完成" : "待核对")))}
          {!loading && !partial && !alerts.length && !notifications.length && <p>{text("暂无通知","No notifications")}</p>}</>}
        {loading && <p className="lake-loading" role="status">{text("正在读取本机记录…","Loading local records…")}</p>}
        {partial && (panel === "alerts" ? <>
          <p role="alert">{text("任务记录未加载", "Task history could not be loaded.")}</p>
          <button onClick={() => { setLoading(true); setPartial(false); reload(n => n + 1); }}><RefreshCw/>{text("重试", "Retry")}</button>
        </> : <small>{text("部分本机记录暂时无法读取","Some local records are unavailable.")}</small>)}
      </div>
    </dialog>
  </div>;
}
