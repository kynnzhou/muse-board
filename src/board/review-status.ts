export type MuseDiscoveryHealth = {
  error: string | null;
  checking: boolean;
  failures: number;
  checkedAtMs: number;
  lastSuccessAtMs: number;
  nextCheckAtMs: number;
};
export type MuseReviewReport = [string, number, MuseDiscoveryHealth?];

const discoveryReasons: Record<string, string> = {
  auth: "待办接口未接受登录凭据",
  cookies: "账号登录凭据读取失败",
  cookie_timeout: "账号登录凭据读取超时",
  proxy: "代理配置不可用",
  connect_timeout: "待办连接建立超时",
  web_required: "该账号需要通过官方网页建立连接",
  gateway: "待办网关凭据获取失败",
  ws_connect: "待办网关连接失败",
  ws_timeout: "待办网关连接超时",
  ws_closed: "待办网关提前断开连接",
  ws_protocol: "待办网关握手响应不兼容",
  secure_channel: "待办安全通道建立失败",
  transport: "待办网络通道建立失败",
  tls: "待办安全连接校验失败",
  ws_rejected: "待办网关未接受连接请求",
  connection: "待办连接建立失败",
  request_timeout: "待办接口响应超时",
  request: "待办请求传输失败",
  forbidden: "待办接口拒绝访问（403）",
  rate_limit: "待办接口限流（429）",
  http_timeout: "待办网关请求超时",
  http_500: "待办网关内部错误（500）",
  http_502: "待办网关暂时不可达（502）",
  http_503: "待办网关暂时不可用（503）",
  http_504: "待办网关上游超时（504）",
  http_server: "待办网关返回服务端错误",
  http: "待办接口返回错误状态",
  invalid_response: "待办接口返回失败结果",
  schema: "待办接口返回格式未识别",
  unavailable: "待办检查未完成，原因尚未确定",
};

export function discoveryMessage(health?: MuseDiscoveryHealth, now = Date.now()) {
  if (!health) return "";
  if (health.error) {
    const reason = discoveryReasons[health.error] ?? discoveryReasons.unavailable;
    const seconds = Math.max(0, Math.ceil((health.nextCheckAtMs - now) / 1000));
    const retry = health.checking ? "正在复查" : seconds > 60
      ? `约 ${Math.ceil(seconds / 60)} 分钟后复查`
      : seconds > 0 ? `约 ${seconds} 秒后复查` : "等待复查";
    return `${reason} · ${retry}。网页审批单独运行，检查失败不等于没有待办。`;
  }
  if (health.checking) return "正在检查待办，网页审批单独运行";
  return health.lastSuccessAtMs > 0 ? "上次待办检查成功" : "尚未完成首次待办检查";
}

export const reviewMessages: Record<string, string> = {
  retained: "任务结束尚未确认，页面保留，停止无待办时的自动唤醒、切页和刷新",
  panelClosed: "没有已发现的待审批，允许批准侧栏关闭。发现新待审批后在后台打开",
  panelUnavailable: "有待审批，但未找到唯一可靠的侧栏入口或已连续尝试 3 次。保留页面，请打开 Muse 右侧批准页",
  taskRunning: "检测到任务仍在执行，保留网页，不会因长时间没有新回复而休眠",
  recoveryExhausted: "本轮已尝试 3 次刷新仍未确认恢复，停止自动唤醒和刷新。请检查网络或重新登录，审批监听仍保留",
  standby: "待命休眠，网页已释放。每约 3 分钟只读检查待审批，有任务时按需激活。不保证发现所有官方互联任务",
  standbyLoaded: "无已知任务，停止自动唤醒和刷新。安全检查通过并连续安静 3 分钟后释放后台网页",
  discoveryUnknown: "待办接口状态尚未确认，失败后退避重试。网页审批单独运行，不把检查失败当作没有任务",
  demandApproval: "发现待审批请求，正在按需连接账号。仅按已有授权规则处理",
  completionUnknown: "官方互联任务结束尚未确认，页面保留，已停止无待办时的自动唤醒和刷新。出现新待审批后重新激活",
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
  manualPayment: "命中此账号配置的资金类拦截词。可在审批设置中编辑拦截词或切换全量审批。",
  manualAccount: "命中此账号配置的账号操作拦截词。可在审批设置中修改规则。",
  manualPermission: "命中此账号配置的授权类拦截词。可在审批设置中修改规则。",
  manualUnavailable: "命中此账号配置的请求状态拦截词。历史记录与防重复点击始终生效。",
  manualStructure: "请求内容过长、文字方向异常或包含额外选择，无法确认授权范围，暂停自动点击。",
  manualProtected: "请求命中共享保护规则，暂停自动点击。",
  manualKeyword: "请求命中此账号配置的拦截关键词。可在审批设置中编辑关键词或切换模式，历史记录与防重复点击始终生效。",
  submitted: "已点击，请在 Muse 批准记录中核对",
  error: "检查异常，请刷新 Muse 网页",
};

const labels: Record<string, [string, string]> = {
  retained: ["任务结束未确认", ""],
  panelClosed: ["批准侧栏已关闭", ""],
  panelUnavailable: ["无法打开批准侧栏", "warn"],
  taskRunning: ["任务执行中", ""],
  recoveryExhausted: ["恢复已暂停", "warn"],
  standby: ["待命休眠", ""],
  standbyLoaded: ["待命待回收", ""],
  discoveryUnknown: ["待办状态未知", "warn"],
  demandApproval: ["待审批激活中", ""],
  completionUnknown: ["任务结束未确认", ""],
  taskSettling: ["任务收尾中", ""],
  pageConnected: ["页面已连接", "ok"],
  foregroundIdle: ["前台空闲", ""],
  waiting: ["审批监听中", ""],
  submitted: ["已点击", "ok"],
  manual: ["需人工核对", "warn"],
  manualPayment: ["资金操作待确认", "warn"],
  manualAccount: ["账号操作待确认", "warn"],
  manualPermission: ["授权范围待确认", "warn"],
  manualUnavailable: ["请求状态需核对", "warn"],
  manualStructure: ["审批结构需核对", "warn"],
  manualProtected: ["保护规则已拦截", "warn"],
  manualKeyword: ["命中拦截关键词", "warn"],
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

// Preserve detailed reasons alongside the primary account summary.
export function reviewPresentation(status: string, clicks = 0, health?: MuseDiscoveryHealth) {
  const [detail, tone] = labels[status] ?? labels.unavailable;
  let summary = "需要处理";
  if (["standby","standbyLoaded","pageConnected","foregroundIdle","panelClosed","waiting"].includes(status)) summary = "待命";
  else if (["completionUnknown","retained"].includes(status)) summary = "结束未确认";
  else if (["taskRunning","taskSettling","holdTask"].includes(status)) summary = "处理中";
  else if (["demandApproval","opening","expanding","submitted","loadingPanel"].includes(status)) summary = "审批处理中";
  else if (["starting","absent","retry","waking","disconnected","stalled","viewStalled","panelStalled","idleWatching","idleCheck","idleStalled","verifyingReload","checkingConnection","cooldown","refreshing"].includes(status)) summary = "连接恢复中";
  else if (["holdForeground","holdRecent","holdDialog","holdUpload","holdDraft","holdProgress","browsing"].includes(status)) summary = "暂缓恢复";
  else if (status === "discoveryUnknown") summary = health?.checking
    ? health.error ? "正在复查待办" : "正在检查待办"
    : health?.error ? "待办检查异常" : "待办待检查";
  else if (["timeout","unavailable"].includes(status)) summary = "连接待确认";
  else if (["off","paused"].includes(status)) summary = "已暂停";
  const count = clicks > 0 ? ' · 本页已点击 ' + clicks + ' 次' : "";
  const message = reviewMessages[status] ?? "未识别的状态，请查看账号详情";
  const discovery = discoveryMessage(health);
  return { summary, tone: summary === "连接恢复中" || (status === "discoveryUnknown" && !health?.error) ? "" : tone,
    title: detail + ' · ' + message + count + (discovery ? ' · ' + discovery : '') };
}
