import type { GroupChatMessage } from "../types";

type Message = GroupChatMessage;

export function reviewStatus(m: Message) {
  if (m.task?.kind !== "commander_summary" || m.sender?.providerId !== "muse" || m.status !== "done") return null;
  const label = m.stageLabel ?? "";
  if (label.includes("指挥官拒答")) return { badge: "汇总未完成", warn: true };
  if (label.includes("AI 验收通过")) return { badge: "AI 验收通过", warn: false };
  if (m.task.hasDispatch) return { badge: "已派返工", warn: false };
  if (label.includes("待核验")) return { badge: "待核验", warn: true };
  return null;
}

// Only inherit a review from the same account, request and parent chain.
export function reviewRoot(messages: Message[], message: Message): Message {
  if (message.sender?.providerId !== "muse" || message.task?.kind !== "reply") return message;
  const seen = new Set<string>();
  let current = message;
  while (current.task?.kind === "reply" && current.replyToId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = messages.find((m) => m.id === current.replyToId);
    if (!parent || parent.role !== "assistant" || parent.task?.userMsgId !== message.task.userMsgId ||
        parent.sender?.providerId !== message.sender.providerId || parent.sender.uuid !== message.sender.uuid) return message;
    current = parent;
  }
  return current.task?.kind === "commander_summary" || current.task?.kind === "commander_worker" ? current : message;
}

// Older attempts remain readable but cannot initiate another review.
export function currentSummary(messages: Message[], m: Message) {
  if (m.task?.kind !== "commander_summary") return false;
  const round = m.hopDepth ?? 0;
  let found = false;
  for (const other of messages) {
    if (other.id === m.id) {
      found = true;
      continue;
    }
    if (other.task?.userMsgId !== m.task.userMsgId) continue;
    if (other.task.kind === "reply" && other.status !== "done" && other.status !== "error") {
      const root = reviewRoot(messages, other);
      if (root !== other && (root.hopDepth ?? 0) === round) return false;
    }
    if (other.task.kind !== "commander_summary" && other.task.kind !== "commander_worker") continue;
    if ((other.hopDepth ?? 0) > round) return false;
    if ((other.hopDepth ?? 0) !== round) continue;
    if (found && other.task.kind === "commander_summary") return false;
    if (other.status !== "done" && other.status !== "error") return false;
  }
  return found;
}

// Mirror project_review::latest. Keep earlier accepted work for members who
// were not assigned a revision. Never pull in a different user request.
export function reviewSources(messages: Message[], summary: Message) {
  const rows = new Map<string, Message>();
  if (summary.task?.kind !== "commander_summary" || !summary.task.userMsgId) return [];
  for (const m of messages) {
    if (m.role !== "assistant" || !m.sender || m.task?.kind !== "commander_worker" ||
        m.task.userMsgId !== summary.task.userMsgId || (m.hopDepth ?? 0) > (summary.hopDepth ?? 0)) continue;
    const key = m.sender.providerId + "::" + m.sender.uuid;
    const prev = rows.get(key);
    if (!prev || (prev.hopDepth ?? 0) <= (m.hopDepth ?? 0)) rows.set(key, m);
  }
  return Array.from(rows.values());
}

// Follow completed tool replies attached to one member's submission. Earlier
// replies remain context, while the last delivered message is the scroll target.
export function reviewDelivery(messages: Message[], root: Message) {
  const chain: Message[] = [root];
  const sender = root.sender;
  const userMsgId = root.task?.userMsgId;
  if (!sender || !userMsgId) return root.status === "done" ? chain : [];
  const seen = new Set([root.id]);
  for (let index = 0; index < chain.length; index++) {
    const parent = chain[index];
    for (const child of messages) {
      if (
        child.role !== "assistant" ||
        child.replyToId !== parent.id ||
        seen.has(child.id) ||
        child.sender?.providerId !== sender.providerId ||
        child.sender?.uuid !== sender.uuid ||
        child.task?.userMsgId !== userMsgId
      ) {
        continue;
      }
      seen.add(child.id);
      chain.push(child);
    }
  }
  return chain.filter((m) => m.status === "done");
}
