import { invoke } from "@tauri-apps/api/core";

export const reviewMessages: Record<string, string> = {
  starting: "正在检查审核卡…",
  absent: "正在连接后台网页…",
  login: "请先登录此账号",
  isolated: "同代理保活限制，当前账号无法常驻",
  capacity: "已达保活上限，请在应用设置中增加窗口数",
  blocked: "账号资料不可用，暂时无法启动",
  unsupported: "当前系统不支持该账号的网页代理",
  retry: "后台加载失败，约 30 秒后重试",
  opening: "正在打开审核面板",
  missing: "未连接审批脚本，请刷新 Muse 网页",
  timeout: "网页未响应，正在重试",
  paused: "离线或登录中，已暂停",
  off: "网页审批已暂停",
  waiting: "监听中，等待匹配的审核卡",
  expanding: "正在展开审核请求",
  unmatched: "未能核对卡片标题或待审核区域",
  choices: "卡片选项不明确，请手动核对",
  manual: "请求触发保护规则，请手动核对",
  submitted: "已点击，请在 Muse 批准记录中核对",
  error: "检查异常，请刷新 Muse 网页",
};

const labels: Record<string, [string, string]> = {
  waiting: ["后台监听中", "ok"],
  submitted: ["已点击", "ok"],
  manual: ["需人工核对", "warn"],
  choices: ["需人工核对", "warn"],
  unmatched: ["未匹配审批卡", "warn"],
  login: ["需重新登录", "error"],
  starting: ["正在检查", ""],
  absent: ["正在连接网页", ""],
  opening: ["打开审批面板", ""],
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
  node.dataset.tone = tone;
  node.title = (reviewMessages[status] ?? labels.unavailable[0]) + count;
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
        document.querySelectorAll<HTMLElement>(selector).forEach((el) => {
          if (el.dataset.museWatch === uuid) paint(el, uuid);
        });
      });
  });
}
