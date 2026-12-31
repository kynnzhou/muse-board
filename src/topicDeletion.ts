import type { CueDirectChatRecord, ManagerSnapshot } from "./types";

export function currentTopicId(chat?: CueDirectChatRecord) {
  // Older chats may predate topic IDs. Bind confirmation to a specific message in that case.
  return chat?.activeTopicId || (chat?.messages.length ? `legacy:${chat.messages.at(-1)!.id}` : "");
}

export function deletionTarget(state: ManagerSnapshot, providerId: string, uuid: string, topicId: string, current: boolean) {
  const chat = state.cueDirectChats?.find(c => (c.providerId ?? "cue") === providerId && c.accountUuid === uuid);
  if (!chat || !topicId || topicId === "__current__" || current !== (currentTopicId(chat) === topicId)) return;
  const archived = current ? undefined : chat.archivedTopics?.find(t => t.id === topicId);
  const messages = current ? chat.messages : archived?.messages;
  if (!messages) return;
  const owner = `direct:${providerId}:${uuid}:${current ? chat.activeTopicId ?? "" : topicId}`;
  const expectedCount = messages.length + (state.historyStarts?.[owner] ?? 0);
  const expectedLastId = messages.at(-1)?.id ?? "";
  const busy = messages.some(m => ["queued", "sending", "streaming", "waiting_approval"].includes(m.status)
    || m.pendingApproval || m.task?.submissionUnconfirmed);
  const title = (current ? chat.activeTopicTitle : archived?.title)?.trim() || messages[0]?.content?.trim().slice(0, 48);
  return { title, busy, args: { providerId, uuid, topicId, current, expectedCount, expectedLastId } };
}

export function deferDeletion(tick: (seconds: number) => void, commit: () => void) {
  let remaining = 5;
  tick(remaining);
  const timer = setInterval(() => {
    if (--remaining > 0) return tick(remaining);
    clearInterval(timer);
    commit();
  }, 1000);
  return () => clearInterval(timer);
}
