import type { CueDirectChatRecord } from "./types";

// Keep the storage slot stable for pending file reads, even when a temporary topic gets an ID.
export class TopicDrafts {
  private slots = new Map<string, string>();
  private temporary = new Map<string, { key: string; message?: string; archived: Set<string> }>();
  private sequence = 0;

  key(provider: string, uuid: string, chat?: CueDirectChatRecord, creating = false) {
    const account = JSON.stringify([provider, uuid]);
    const id = chat?.activeTopicId;
    const temporary = this.temporary.get(account);
    if (!id) {
      if (temporary) {
        temporary.message ??= chat?.messages.at(-1)?.id;
        return temporary.key;
      }
      const key = JSON.stringify([provider, uuid, null, ++this.sequence]);
      this.temporary.set(account, { key, message: chat?.messages.at(-1)?.id,
        archived: new Set(chat?.archivedTopics?.map(t => t.id)) });
      return key;
    }
    if (temporary) {
      // A switch can assign the old ID on archive, not on the new active topic.
      const message = temporary.message;
      const assigned = message
        ? chat.messages.some(m => m.id === message) ? id
          : chat.archivedTopics?.find(t => t.messages.some(m => m.id === message))?.id
        : creating && !temporary.archived.has(id) && chat.messages.length ? id : undefined;
      if (assigned) this.slots.set(JSON.stringify([provider, uuid, assigned]), temporary.key);
      this.temporary.delete(account);
    }
    return this.byId(provider, uuid, id);
  }

  byId(provider: string, uuid: string, id: string) {
    const key = JSON.stringify([provider, uuid, id]);
    return this.slots.get(key) ?? key;
  }
}

export class AttachmentReads {
  private pending = new Set<string>();
  busy(key: string) { return this.pending.has(key); }
  async run(key: string, read: () => Promise<unknown>) {
    if (this.busy(key)) return;
    this.pending.add(key);
    try { await read(); } finally { this.pending.delete(key); }
  }
}
