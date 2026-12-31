import type {
  AccountRecord,
  CueDirectChatRecord,
  GroupChatMessage,
  ManagerSnapshot,
} from "../types";
import { defaultPolicy, holdReason, pendingTopics, type Policy } from "./taskScheduler.ts";

export type BoardState = Pick<
  ManagerSnapshot,
  "accounts" | "cueDirectChats" | "stateVersion"
> &
  Partial<Pick<ManagerSnapshot, "warmAccounts">>;
export type Phase =
  | "idle"
  | "cancelled"
  | "disconnected"
  | "queued"
  | "sending"
  | "running"
  | "review"
  | "error"
  | "done";
export type Job = {
  account: AccountRecord;
  phase: Phase;
  prompt: string;
  message?: GroupChatMessage;
  error?: string;
  hold?: string;
  topics?: ReturnType<typeof pendingTopics>;
};
export type Context = [string, string, string];
function contextOf(state: BoardState | undefined, id: string): Context {
  const chat = state?.cueDirectChats?.find(
    (c) => c.providerId === "muse" && c.accountUuid === id,
  );
  return [
    chat?.activeTopicId ?? "",
    chat?.threadUrl ?? "",
    chat?.messages.at(-1)?.id ?? "",
  ];
}
export interface Transport {
  send(id: string, content: string, context: Context, original?: string): Promise<BoardState>;
  read(): Promise<BoardState>;
}
const pending = new Set(["sending", "streaming", "waiting_approval", "queued"]);
export const busy = (phase: Phase) =>
  ["running", "sending", "review", "queued"].includes(phase);
export const executing = (phase: Phase) => phase === "running" || phase === "sending";

function jobFor(account: AccountRecord, chat?: CueDirectChatRecord): Job {
  const messages = chat?.messages ?? [];
  const replies = messages.filter((m) => m.role === "assistant");
  const message = replies.find((m) => pending.has(m.status) && m.status !== "waiting_approval")
    ?? replies.find((m) => m.status === "waiting_approval") ?? replies.at(-1);
  const prompt = message
    ? (messages
        .slice(0, messages.indexOf(message))
        .reverse()
        .find((m) => m.role === "user")?.content ?? "")
    : "";
  let phase: Phase = "idle";
  if (message?.status === "waiting_approval") phase = "review";
  else if (message && pending.has(message.status)) phase = "running";
  else if (account.authState !== "authenticated") phase = "disconnected";
  else if (message?.status === "error" || message?.status === "needs_auth")
    phase = "error";
  else if (message?.status === "cancelled") phase = "cancelled";
  else if (message?.status === "done") phase = "done";
  return {
    account,
    message,
    phase,
    prompt,
    error: message?.error ?? undefined,
  };
}

// On restart recover only unsubmitted drafts. Never replay a pending send.
const draftKey = "muse-board.unsent.v1";
export function readDrafts(): Record<string, string> {
  try {
    const entries = JSON.parse(localStorage.getItem(draftKey) || "{}");
    return Object.fromEntries(Object.entries(entries).filter(([,v]) => typeof v === "string")) as Record<string,string>;
  } catch { return {}; }
}
export class BoardQueue {
  private state?: BoardState;
  private waiting = new Map<
    string,
    { text: string; original?: string; context: Context; restoreDraft: boolean }
  >();
  private sending = new Map<string, { text: string; original?: string }>();
  private errors = new Map<string, string>();
  policy = defaultPolicy();
  reservations = { accounts: [] as string[], running: 0 };
  updateReservations(next: typeof this.reservations) {
    if (!Array.isArray(next?.accounts) || !Number.isInteger(next.running) || next.running < 0)
      throw Error("无法核对独立任务占用，请刷新后重试");
    if (!this.waiting.size && this.reservations.running === next.running &&
        this.reservations.accounts.length === next.accounts.length &&
        next.accounts.every((id, i) => this.reservations.accounts[i] === id)) return;
    this.reservations = next;
    this.advance();
  }
  private syncing = false;
  private reading = false;
  private transport: Transport;
  changed: () => void = () => {};
  warning = "";
  constructor(transport: Transport) {
    this.transport = transport;
  }
  saveDrafts(drafts: Record<string,string>) {
    const unsent = { ...drafts };
    for (const [id, job] of this.waiting) {
      if (job.restoreDraft) unsent[id] = job.original ?? job.text;
    }
    localStorage.setItem(draftKey, JSON.stringify(unsent));
  }
  hasOpenWebview(id: string) {
    return (
      this.state?.warmAccounts?.some(
        (a) => a.providerId === "muse" && a.uuid === id,
      ) ?? false
    );
  }
  get max() {
    return this.policy.limit;
  }
  get stopped() {
    return this.policy.paused;
  }
  get count() {
    return this.waiting.size;
  }
  get active() {
    return this.sending.size;
  }
  setLimit(n: number) {
    if (Number.isInteger(n) && n >= 1 && n <= 10) this.policy.limit = n;
    this.advance();
  }
  pause(value: boolean) {
    this.policy.paused = value;
    this.advance();
  }
  async configure(write: (policy: Policy) => Promise<Policy>) {
    if (this.syncing) throw Error("请等待调度设置保存完成");
    this.syncing = true;
    try {
      const next = await write(structuredClone(this.policy));
      if (!next?.modes || !Array.isArray(next.proxyFailures) || !Number.isInteger(next.limit))
        throw Error("无法读取调度设置");
      this.policy = next;
    } catch (error) {
      // A lost response may already have paused this account on disk.
      this.policy.paused = true;
      throw error;
    } finally {
      this.syncing = false;
      this.advance();
    }
  }
  get order() {
    return [...this.waiting.keys()];
  }
  prioritize(id: string) {
    const job = this.waiting.get(id);
    if (!job) return;
    this.waiting = new Map([[id, job], ...this.waiting]);
    this.advance();
  }
  // Never carry injected references or a team request into a different account.
  reassign(from: string, to: string) {
    const job = this.waiting.get(from);
    const target = this.rows().find(r => r.account.uuid === to);
    if (!job?.restoreDraft || job.original == null || !target || target.hold ||
        target.account.authState !== "authenticated" || busy(target.phase)) return false;
    this.waiting.delete(from);
    this.restore(to, job.original, job.original);
    this.advance();
    return true;
  }
  canRestore(id: string) {
    return this.waiting.get(id)?.restoreDraft !== false;
  }
  remove(id: string) {
    this.waiting.delete(id);
    this.advance();
  }
  update(state: BoardState) {
    if ((state.stateVersion ?? 0) < (this.state?.stateVersion ?? 0)) return;
    this.state = state;
    const ids = new Set(
      state.accounts.filter((a) => a.providerId === "muse").map((a) => a.uuid),
    );
    for (const [id, job] of this.waiting) {
      if (ids.has(id)) continue;
      this.waiting.delete(id);
      if (job.restoreDraft) this.restore(id, job.text, job.original);
    }
    for (const id of this.errors.keys())
      if (!ids.has(id)) this.errors.delete(id);
    this.advance();
  }
  private base() {
    const chats = new Map(
      (this.state?.cueDirectChats ?? [])
        .filter((c) => c.providerId === "muse")
        .map((c) => [c.accountUuid, c]),
    );
    return (this.state?.accounts ?? [])
      .filter((a) => a.providerId === "muse")
      .map((a) => {
        const chat = chats.get(a.uuid);
        const topics = pendingTopics(chat);
        const row = jobFor(a, chat);
        row.topics = topics;
        const reserved = this.reservations.accounts.includes(a.uuid);
        row.hold = holdReason(a, this.policy, reserved || topics.length > 0 || this.sending.has(a.uuid));
        if (!row.hold && reserved) row.hold = "独立话题或创作任务未结束";
        if (!row.hold && topics.some(t => t.archived)) row.hold = "历史话题有未完成任务";
        return row;
      });
  }
  rows(): Job[] {
    return this.base().map((row) => {
      const id = row.account.uuid;
      const prompt = this.sending.get(id)?.text ?? this.waiting.get(id)?.text;
      if (prompt)
        return {
          ...row,
          prompt,
          message: undefined,
          error: undefined,
          phase: this.sending.has(id) ? "sending" : "queued",
        };
      if (this.errors.has(id) && !busy(row.phase))
        return { ...row, phase: "error", error: this.errors.get(id) };
      return row;
    });
  }
  contextKey(id: string) {
    return JSON.stringify(contextOf(this.state, id));
  }
  originalText(id: string) {
    return this.waiting.get(id)?.original;
  }
  enqueue(
    drafts: Record<string, string>,
    restoreDraft = true,
    originals?: Record<string, string>,
  ) {
    const accepted: string[] = [];
    for (const row of this.rows()) {
      const id = row.account.uuid;
      const text = drafts[id]?.trim();
      if (
        !text ||
        text.length > 60000 ||
        busy(row.phase) ||
        row.hold ||
        row.account.authState !== "authenticated"
      )
        continue;
      this.errors.delete(id);
      this.waiting.set(id, {
        text,
        original: originals?.[id],
        context: contextOf(this.state, id),
        restoreDraft,
      });
      accepted.push(id);
    }
    this.advance();
    return accepted;
  }
  async refresh() {
    if (this.reading) return;
    this.reading = true;
    try {
      const state = await this.transport.read();
      this.warning = "";
      this.update(state);
    } catch {
      this.warning = "无法读取最新状态，已暂停派发。请刷新后继续。";
      this.pause(true);
    } finally {
      this.reading = false;
    }
  }
  restore: (id: string, text: string, original?: string) => void = () => {};
  private advance() {
    if (!this.syncing && !this.stopped && !this.warning && this.waiting.size) {
      const rows = this.base();
      // A refresh can drop an account before its send settles. Count it until then.
      let occupied = this.reservations.running + this.sending.size;
      for (const row of rows) {
        const active = row.topics?.filter(t => t.message.status !== "waiting_approval").length ?? 0;
        occupied += Math.max(0, active - Number(this.sending.has(row.account.uuid)));
      }
      for (const [id, { text, original, context, restoreDraft }] of this.waiting) {
        const current = contextOf(this.state, id);
        const row = rows.find((r) => r.account.uuid === id);
        if (
          !row ||
          row.account.authState !== "authenticated" ||
          // A pending approval still owns this account, but not a dispatch slot.
          busy(row.phase) ||
          this.sending.has(id) ||
          current.some((item, i) => item !== context[i])
        ) {
          this.waiting.delete(id);
          if (restoreDraft) this.restore(id, text, original);
          this.errors.set(id, "账号或对话已变，未派发。请检查后再试。");
          continue;
        }
        if (row.hold) continue;
        if (occupied >= this.max) break;
        occupied++;
        this.waiting.delete(id);
        this.sending.set(id, { text, original });
        void this.dispatch(id, text, original, context, restoreDraft);
      }
    }
    this.changed();
  }
  private async dispatch(
    id: string,
    text: string,
    original: string | undefined,
    context: Context,
    restoreDraft: boolean,
  ) {
    try {
      const state = await this.transport.send(id, text, context, original);
      this.sending.delete(id);
      this.update(state);
    } catch (err) {
      this.sending.delete(id);
      this.errors.set(id, String(err));
      if (restoreDraft) this.restore(id, text, original);
    }
    this.advance();
  }
}
