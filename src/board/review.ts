import { invoke } from "@tauri-apps/api/core";

export const reviewMessages: Record<string, string> = {
  taskRunning: "检测到任务仍在执行，保留网页，不会因长时间没有新回复而休眠",
  recoveryExhausted: "本轮已尝试 3 次刷新仍未确认恢复，停止自动唤醒和刷新。请检查网络或重新登录，审批监听仍保留",
  standby: "待命休眠，网页已释放。每约 3 分钟只读检查待审批，有任务时按需激活。不保证发现所有官方互联任务",
  standbyLoaded: "无已知任务，停止自动唤醒和刷新。安全检查通过并连续安静 3 分钟后释放后台网页",
  discoveryUnknown: "待办检查尚未成功或连接不可用。当前状态未知，失败后退避重试，不把失败当作没有任务",
  demandApproval: "发现待审批请求，正在按需连接账号。仅按已有授权规则处理",
  completionUnknown: "已激活，但任务结束尚未确认。继续保留页面，避免中断长任务或子任务",
  taskSettling: "任务正在执行或收尾。确认无运行任务、审批、草稿和上传并连续安静 3 分钟后休眠",
  pageConnected: "当前页面显示已连接，无已知任务，不主动唤醒或刷新",
  foregroundIdle: "当前页面显示空闲，无法据此确认服务端连接。无已知任务时不主动唤醒或刷新，当前输入受到保护",
  starting: "正在检查审核卡…",
  absent: "正在连接后台网页…",
  login: "请先登录此账号",
  isolated: "同代理保活限制，当前账号无法常驻",
  capacity: "已达保活上限，请在应用设置中增加窗口数",
  blocked: "账号资料不可用，暂时无法启动",
  unsupported: "当前系统不支持该账号的网页代理",
  retry: "后台加载失败，约 30 秒后重试",
  opening: "正在切换到 Muse 批准页",
  waking: "Muse 显示休眠或断开，正在尝试唤醒网页",
  disconnected: "Muse 仍未连接。仅在后台且检测不到草稿和任务时尝试刷新，请检查网络或手动刷新",
  browsing: "正在使用其他面板，切到其他账号后会尝试恢复批准页",
  loadingPanel: "已选中批准页，正在等待 Muse 加载审批内容",
  stalled: "批准页首次加载超时，等待账号空闲后自动刷新一次",
  viewStalled: "当前账号空闲，批准页仍是加载占位图。安全检查通过后自动刷新一次，操作网页会取消刷新",
  panelStalled: "批准页内容持续未加载，等待后台安全检查和刷新时段",
  idleWatching: "Muse 显示空闲，尚未确认连接。后台满 8 秒尝试轻量唤醒，持续 60 秒空闲后重开批准面板，仍未恢复且通过安全检查时排队刷新",
  idleCheck: "Muse 持续空闲，正在尝试唤醒并重开批准面板。再观察 30 秒，仍未恢复且通过安全检查后排队刷新",
  idleStalled: "批准面板仍未恢复，等待后台安全检查和错峰刷新",
  verifyingReload: "已请求刷新，正在确认网页是否重新加载。未确认时会按间隔重试",
  checkingConnection: "正在检查 Muse 是否持续显示已连接、批准页是否就绪。连续 60 秒稳定后恢复正常监听状态",
  cooldown: "多次尝试后仍未确认恢复，继续监听。等待 10 分钟后再检查是否需要刷新",
  refreshing: "正在刷新 Muse 网页，加载完成后会重新打开批准页",
  holdForeground: "当前账号正在前台，切到其他账号后会重新检查，避免打断输入",
  holdRecent: "网页最近有操作或审批，满 60 秒后重新检查",
  holdDialog: "Muse 网页中有弹窗，请处理后再试",
  holdTask: "网页有运行中的任务或通话，结束后会重新检查",
  holdUpload: "检测到附件或上传，完成或移除后会重新检查",
  holdDraft: "检测到未提交内容，暂缓整页刷新。请先保存草稿，输入框清空后会自动复查",
  holdRequest: "检测到可能待处理的请求，请核对审批卡片",
  holdProgress: "检测到仍在进行的操作或无法识别的进度条，暂缓整页刷新，进度消失后自动复查",
  refreshFailed: "批准页仍未加载，后台会继续检查。请确认登录状态和网络连接",
  notReady: "尚未检测到批准页内容，请确认 Muse 右侧面板已展开",
  missing: "未连接审批脚本，请刷新 Muse 网页",
  timeout: "网页未响应，正在重试",
  paused: "离线或登录中，已暂停",
  off: "网页审批已暂停",
  waiting: "已检测到批准页内容，正在监听审核卡。此状态无法确认 Muse 服务端在线",
  expanding: "正在展开审核请求",
  unmatched: "未能核对卡片标题或待审核区域",
  choices: "卡片选项不明确，请手动核对",
  manual: "请求触发保护规则，请手动核对",
  manualPayment: "审批卡提到支付、付款或转账，可能出现在停止条件中。请核对实际授权范围。",
  submitted: "已点击，请在 Muse 批准记录中核对",
  error: "检查异常，请刷新 Muse 网页",
};

const labels: Record<string, [string, string]> = {
  taskRunning: ["任务执行中", ""],
  recoveryExhausted: ["恢复已暂停", "warn"],
  standby: ["待命休眠", ""],
  standbyLoaded: ["待命待回收", ""],
  discoveryUnknown: ["待办状态未知", "warn"],
  demandApproval: ["待审批激活中", ""],
  completionUnknown: ["等待确认结束", "warn"],
  taskSettling: ["任务收尾中", ""],
  pageConnected: ["页面已连接", "ok"],
  foregroundIdle: ["前台空闲", ""],
  waiting: ["审批监听中", ""],
  submitted: ["已点击", "ok"],
  manual: ["需人工核对", "warn"],
  manualPayment: ["含支付词，需核对", "warn"],
  choices: ["选项不明，需核对", "warn"],
  unmatched: ["未匹配审批卡", "warn"],
  login: ["需重新登录", "error"],
  starting: ["正在检查", ""],
  absent: ["正在连接网页", ""],
  opening: ["打开批准页", ""],
  waking: ["正在唤醒", ""],
  disconnected: ["Muse 未连接", "warn"],
  browsing: ["正在浏览其他面板", ""],
  loadingPanel: ["批准页加载中", ""],
  stalled: ["等待自动刷新", "warn"],
  viewStalled: ["批准页准备刷新", "warn"],
  panelStalled: ["批准页等待刷新", "warn"],
  idleWatching: ["空闲待唤醒", ""],
  idleCheck: ["空闲唤醒中", ""],
  idleStalled: ["空闲等待刷新", "warn"],
  verifyingReload: ["正在核实刷新", ""],
  checkingConnection: ["正在确认连接", ""],
  cooldown: ["刷新冷却中", ""],
  refreshing: ["正在刷新网页", ""],
  holdForeground: ["前台暂缓刷新", "warn"],
  holdRecent: ["等待操作结束", ""],
  holdDialog: ["等待关闭弹窗", "warn"],
  holdTask: ["任务执行中", ""],
  holdUpload: ["有附件或上传", "warn"],
  holdDraft: ["有未提交内容", "warn"],
  holdRequest: ["请核对待办", "warn"],
  holdProgress: ["网页仍在加载", "warn"],
  refreshFailed: ["批准页加载超时", "warn"],
  notReady: ["批准页未就绪", "warn"],
  expanding: ["展开审批请求", ""],
  isolated: ["保活受限", "warn"],
  capacity: ["保活窗口已满", "warn"],
  blocked: ["账号不可用", "error"],
  unsupported: ["代理不受支持", "error"],
  retry: ["等待重试", "warn"],
  missing: ["审批未连接", "warn"],
  timeout: ["网页未响应", "warn"],
  paused: ["审批已暂停", ""],
  off: ["审批已暂停", ""],
  error: ["检查异常", "error"],
  unavailable: ["状态暂不可用", "warn"],
};
const reports = new Map<
  string,
  { time: number; status: string; clicks: number }
>();
const pending = new Set<string>();
const selector = "[data-muse-watch]";
function paint(node: HTMLElement, id: string) {
  const report = reports.get(id);
  if (!report) return;
  const { status, clicks } = report;
  const [text, tone] = labels[status] ?? labels.unavailable;
  const count = clicks > 0 ? ` · 本页已点击 ${clicks} 次` : "";
  const summary =
    status === "submitted" && clicks > 0 ? `本页已点击 ${clicks} 次` : text;
  if (node.textContent !== summary) node.textContent = summary;
  if (node.dataset.tone !== tone) node.dataset.tone = tone;
  const title = (reviewMessages[status] ?? labels.unavailable[0]) + count;
  if (node.title !== title) node.title = title;
}
// Status requests can settle together. Scan the current DOM once per frame,
// including replacements mounted while a request was in flight.
let paintFrame = 0;
function schedulePaint() {
  if (paintFrame) return;
  paintFrame = requestAnimationFrame(() => {
    paintFrame = 0;
    if (document.hidden || document.getElementById("app")?.inert) return;
    document.querySelectorAll<HTMLElement>(selector).forEach(el => paint(el, el.dataset.museWatch!));
  });
}
// Only read status for opted-in rows. Never switch accounts or refresh the shell.
export function refreshReviewRows() {
  if (document.hidden || document.getElementById("app")?.inert) return;
  const nodes = document.querySelectorAll<HTMLElement>(selector);
  const visible = new Set(Array.from(nodes, (node) => node.dataset.museWatch));
  for (const id of reports.keys()) if (!visible.has(id)) reports.delete(id);
  nodes.forEach((node) => {
    const uuid = node.dataset.museWatch!;
    paint(node, uuid);
    if (pending.has(uuid) || Date.now() - (reports.get(uuid)?.time ?? 0) < 2800)
      return;
    pending.add(uuid);
    void invoke<[string, number]>("muse_review_status", { uuid })
      .then(([status, clicks]) => {
        reports.set(uuid, { time: Date.now(), status, clicks });
      })
      .catch(() => {
        reports.set(uuid, {
          time: Date.now(),
          status: "unavailable",
          clicks: 0,
        });
      })
      .finally(() => {
        pending.delete(uuid);
        schedulePaint();
      });
  });
}
