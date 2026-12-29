import type { AccountRecord, CueDirectChatRecord, GroupChatMessage } from "../types";

import { planUsage } from "./quota.ts";

export type Mode = "now" | "afterCurrent" | "paused";
export type Policy = {
  paused: boolean;
  limit: number;
  perAccount: number;
  modes: Record<string, Mode>;
  proxyFailures: string[];
};
export const defaultPolicy = (): Policy => ({ paused: false, limit: 5, perAccount: 1, modes: {}, proxyFailures: [] });

export function quotaBlocked(a: AccountRecord) {
  const q = a.quotaDetail;
  const spent = (used?: number | null, text?: string | null) =>
    used === 100 || /用尽|耗尽|DEPLETED|剩余\s*0%/i.test(text ?? "");
  const plan = q ? spent(q.planUsedPercent, q.planValue) : a.quotaPercent === 0;
  const extra = spent(q?.extraUsedPercent, q?.extraValue);
  if (/月|周|weekly|monthly/i.test(q?.extraLabel ?? "")) return plan || extra;
  return plan && (extra || !(q?.extraLabel || q?.extraValue || q?.extraUsedPercent != null));
}

export function quotaLabel(a: AccountRecord, label = (value: string) => value) {
  const q = a.quotaDetail;
  const used = planUsage(a);
  const main = used === null ? q?.planValue || a.quotaText || "额度未知" : "已用 " + used + "%";
  return [label(main), q?.extraValue && label(q.extraLabel || "额外额度") + " " + label(q.extraValue)].filter(Boolean).join(" · ");
}

export function holdReason(a: AccountRecord, policy: Policy, occupied: boolean) {
  const mode = policy.modes[a.uuid];
  if (mode === "paused") return "账号已暂停";
  if (mode === "afterCurrent" && occupied) return "当前任务结束后接管";
  if (mode) return "人工接管中";
  if (policy.proxyFailures.includes(a.uuid)) return "代理检查失败，请重新检查出口";
  if (quotaBlocked(a)) return "额度已用尽，请刷新额度";
  return "";
}

export function pendingTopics(chat?: CueDirectChatRecord) {
  const pending: {topicId: string; message: GroupChatMessage; archived: boolean}[] = [];
  if (!chat) return pending;
  function collect(topicId: string, messages: GroupChatMessage[], archived: boolean) {
    for (const message of messages) {
      if (message.role === "assistant" && ["queued", "sending", "streaming", "waiting_approval"].includes(message.status))
        pending.push({ topicId, message, archived });
    }
  }
  collect(chat.activeTopicId ?? "", chat.messages, false);
  for (const topic of chat.archivedTopics ?? []) collect(topic.id, topic.messages, true);
  return pending;
}
