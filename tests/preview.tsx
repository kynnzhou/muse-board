import { createRoot } from "react-dom/client";
import { useState } from "react";
import { BoardQueue } from "../src/board/queue";
import { Board } from "../src/board/Board";
import "../src/styles.css";
const accounts = Array.from({ length: 5 }, (_, i) => ({
  uuid: String(i),
  providerId: "muse",
  alias: ["产品策划", "前端开发", "视频制作", "市场研究", "文档编辑"][i],
  authState: "authenticated",
  quotaPercent: [82, 74, 65, 43, 95][i],
  lightweightChat: false,
  museAutoApproval: { simple: false, browser: false, web: false, receive: false },
  quotaText: "剩余额度 " + [82, 74, 65, 43, 95][i] + "%",
}));
const state: any = { accounts, cueDirectChats: [], stateVersion: 1 };
const job = (id: string, task: string, status: string, reply: string) => {
  state.cueDirectChats = state.cueDirectChats.filter(
    (r: any) => r.accountUuid !== id,
  );
  state.cueDirectChats.push({
    accountUuid: id,
    providerId: "muse",
    messages: [
      { role: "user", content: task },
      {
        role: "assistant",
        status,
        createdAtMs: Date.now() - (state.stateVersion < 5 ? 87000 : 0),
        content: reply,
      },
    ],
  });
  state.stateVersion++;
};
job(
  "0",
  "制定秋季新品发布计划，列出关键节点和各阶段交付物。",
  "streaming",
  `已将发布周期划分为三个阶段。

01   预热期  ·  发布前 14 天
完成核心卖点梳理、主视觉设计与首批样品确认。

02   发布日  ·  当天
同步上线官网专题页和社交媒体内容，收集首批用户反馈。

正在整理第三阶段的复盘指标…`,
);
job(
  "1",
  "梳理新版首页的导航与搜索交互规范",
  "streaming",
  "正在梳理导航与搜索交互…",
);
job(
  "2",
  "为新品发布制作 30 秒短片的分镜脚本",
  "waiting_approval",
  "需要审核 · 使用浏览器",
);
job(
  "3",
  "汇总最近一周的用户反馈并提炼高频需求",
  "done",
  "整理出 3 类主要需求和 8 条改进建议。",
);
const samples = [...state.cueDirectChats];
const q = new BoardQueue({
  read: async () => state,
  send: async (id, text) => {
    job(id, text, "sending", "正在模拟执行…");
    setTimeout(() => {
      job(id, text, "done", "已完成本地演示，未连接 Muse。");
      q.update(state);
    }, 4000);
    return structuredClone(state);
  },
});
q.update(state);
function Demo() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>
        重新打开离线演示
      </button>
      <Board
        open={open}
        queue={q}
        demo={() => {
          for (const chat of samples) {
            if (state.cueDirectChats.includes(chat)) {
              const last = chat.messages.at(-1);
              if (last.status !== "done") {
                last.status = "done";
                last.content = "示例任务已结束，可以输入新任务。";
              }
            }
          }
          state.stateVersion++;
          q.update(state);
        }}
        readReview={async (id) => id === "2" && (accounts[2].museAutoApproval.browser || accounts[2].museAutoApproval.simple)
          ? ["submitted", 1] : ["waiting", 0]}
        approval={async (id, kind, enabled) => {
          const account = accounts.find(a => a.uuid === id)!;
          account.museAutoApproval[kind] = enabled;
          if (id === "2" && (kind === "browser" || kind === "simple") && enabled &&
              q.rows().some(r => r.account.uuid === id && r.phase === "review")) {
            job(id, samples[2].messages[0].content, "done", "已模拟点击「使用浏览器」，未连接 Muse。");
          }
          state.stateVersion++;
          q.update(state);
        }}
        theme={(dark) => {
          document.documentElement.dataset.theme = dark ? "dark" : "light";
        }}
        close={() => setOpen(false)}
        add={() => {
          const n = String(accounts.length);
          accounts.push({
            ...accounts[0],
            museAutoApproval: { simple: false, browser: false, web: false, receive: false },
            uuid: n,
            alias: "演示账号 " + (Number(n) + 1),
          });
          q.update(state);
        }}
        visit={async (id) => {
          const row = q.rows().find((r) => r.account.uuid === id)!;
          if (row.phase === "review" && confirm("模拟通过审批并生成回复？")) {
            job(id, row.prompt, "done", "演示审批已完成。");
            q.update(state);
          } else
            alert(
              row.account.alias +
                " · 本地演示" +
                String.fromCharCode(10) +
                (row.message?.content || "还没有任务"),
            );
        }}
      />
    </>
  );
}
createRoot(document.querySelector("#demo")!).render(<Demo />);
