import { csvText, maxJobs, promptError, type Input, type Kind } from "./studioImport.ts";

export type Task = {
  id: string; accountId: string; prompt: string; status: string;
  requestId?: string; batchId?: string; kind?: string; assetIds?: string[];
  caller?: string; extendId?: string; referenceIds?: string[]; downloadPending?: number[];
  studioProtocol?: boolean; approval?: Approval; failureStage?: string; studioNode?: string;
  result?: { content?: string; error?: string; media?: { kind: string; name?: string; durationMs?: number; local_path?: string }[] };
};
type Approval = { approvalId: string; summary: string; options: { label: string; decision: string }[] };
export type Asset = {
  id: string; name: string; mimeType: string; sizeBytes: number; archivedAtMs: number;
  accountUuid?: string; taskId?: string; sourceId: string; sourceKind: string; sourceMessageId: string;
  studioProtocol?: boolean; prompt?: string;
};
export type Call = <T>(action: string, args: Record<string, unknown>) => Promise<T>;
export const labels = {
  queued: "排队中", submitting: "提交中", submitted: "已提交", running: "生成中",
  waiting_approval: "待审批", needs_review: "待核对", download_pending: "待下载", done: "已归档", failed: "失败", cancelled: "已取消",
};
type Status = keyof typeof labels;
export type Job = {
  requestId: string; line: number; copy: number; kind: Kind; prompt: string; referenceIds: string[];
  status: Status; accountId: string; taskId?: string; assetIds: string[]; error?: string; extendId?: string;
  durationMs?: number; attempts?: { requestId: string; taskId?: string; error?: string }[];
  studioProtocol?: boolean; approval?: Approval; submitted?: boolean;
};
export type Source = { taskId: string; assetId: string };
export type Chain = Source & { accountId: string; steps: number; target?: number; sourceMs?: number };
export type Batch = {
  id: string; project: string; accounts: string[]; jobs: Job[]; paused: boolean; pauseOnLeave?: boolean; created: number;
  selected?: Source; chain?: Chain;
};
export const active = (j: Job) => ["submitted", "submitting", "running", "waiting_approval"].includes(j.status);
export const queueKey = "muse-board.studio.queue.v1";
export const referenceKey = "muse-board.studio.references.v1";

export function makeBatch(inputs: Input[], project: string, accounts: string[], selected?: Source, chain?: Chain): Batch {
  if (!inputs.length || inputs.some(x => promptError(x.prompt) || !Number.isInteger(x.repeat) || x.repeat < 1 || x.repeat > 4))
    throw Error("请检查提示词和重复次数");
  if (inputs.some(x => x.referenceIds.length > 6)) throw Error("单次最多 6 张参考图");
  if (selected && (!selected.taskId || !inputs.every(x => x.referenceIds.length === 1 && x.referenceIds[0] === selected.assetId))) throw Error("请选择要采用的参考图");
  if (chain && (!chain.accountId || !chain.taskId || !chain.assetId || accounts.length !== 1 || accounts[0] !== chain.accountId ||
      inputs.length !== 1 || inputs[0].kind !== "video" || inputs[0].referenceIds.length || inputs[0].repeat !== 1 || !Number.isInteger(chain.steps) ||
      chain.steps < 1 || chain.steps > 6 || (chain.target != null && (!Number.isInteger(chain.target) || chain.target < 1 || chain.target > 60 ||
        (chain.sourceMs != null && chain.sourceMs >= chain.target * 1000)))))
    throw Error("请核对源视频、原账号和续接计划");
  const jobs = inputs.flatMap(({ line, kind, prompt, referenceIds, repeat }) =>
    Array.from({ length: chain?.steps ?? repeat }, (_, n): Job => ({
      line, kind, prompt: prompt.trim(), referenceIds, requestId: crypto.randomUUID(), copy: n + 1,
      accountId: accounts.length === 1 ? accounts[0] : "", status: "queued", assetIds: [],
      extendId: n === 0 ? chain?.taskId : undefined,
    })));
  if (jobs.length > maxJobs) throw Error("每批最多 1000 项");
  return { id: crypto.randomUUID(), created: Date.now(), project: project.trim(), accounts, paused: false, jobs, selected, chain };
}

// A crash between invoke and its response cannot prove whether Muse accepted a job.
export function restoreQueue(raw: string | null): Batch[] {
  const batches: Batch[] = JSON.parse(raw ?? "[]");
  return batches.map(b => ({ ...b, paused: b.jobs.some(j => j.status === "queued"),
    jobs: b.jobs.map(j => j.status === "failed" && j.submitted ? { ...j, status: "needs_review" } :
      active(j) && !j.taskId ? { ...j, status: "needs_review", error: "提交中断，请核对任务记录" } : j) }));
}

export function matchesJob(j: Job, t: Task, batch: Batch) {
  if (!t.id || (j.accountId && t.accountId !== j.accountId) || (t.kind && t.kind !== j.kind) ||
      (t.caller && t.caller !== "board") || (t.batchId && t.batchId !== batch.id) ||
      (t.requestId && t.requestId !== j.requestId) || (t.extendId ?? undefined) !== j.extendId ||
      (t.referenceIds && JSON.stringify(t.referenceIds) !== JSON.stringify(j.referenceIds))) return false;
  if (j.taskId) return t.id === j.taskId;
  return t.prompt === j.prompt;
}

function received(j: Job, t: Task): Job {
  if (!t.id || (j.taskId && j.taskId !== t.id) || (j.accountId && j.accountId !== t.accountId) ||
      (t.requestId && t.requestId !== j.requestId) || (t.kind && t.kind !== j.kind))
    return { ...j, status: "needs_review", error: "返回的任务或账号不匹配" };
  const assetIds = t.assetIds?.filter(Boolean) ?? [];
  const submitted = !!(j.submitted || t.studioNode);
  const status = t.downloadPending?.length ? "download_pending" :
    t.status === "failed" && (submitted || (t.failureStage && t.failureStage !== "before_submit")) ? "needs_review" :
    Object.hasOwn(labels, t.status) && t.status !== "queued" ? t.status as Status : "needs_review";
  const media = t.result?.media ?? [];
  const missing = status === "done" && (!assetIds.length || (media.length > 0 && !media.some(m => m.kind === j.kind)) ||
    (j.extendId && assetIds.length !== 1));
  return { ...j, taskId: t.id, status: missing ? "needs_review" : status, accountId: t.accountId,
    studioProtocol: t.studioProtocol, submitted, approval: status === "waiting_approval" ? t.approval : undefined,
    durationMs: media.at(-1)?.durationMs,
    assetIds, error: missing ? "未找到对应类型的已归档产物" : t.result?.error || undefined };
}

export function exportBatch(b: Batch) {
  return csvText([["batchId", "project", "line", "copy", "kind", "prompt", "reference", "accountId", "status", "taskId", "requestId", "assetIds", "extendId", "selectedTask", "error", "durationMs", "attempts"],
    ...b.jobs.map(j => [b.id, b.project, j.line, j.copy, j.kind, j.prompt, j.referenceIds.join("|"), j.accountId,
      j.status, j.taskId ?? "", j.requestId, j.assetIds.join("|"), j.extendId ?? "", b.selected?.taskId ?? "", j.error ?? "",
      j.durationMs ?? "", JSON.stringify(j.attempts ?? [])])]);
}

export class StudioQueue {
  batches: Batch[];
  private call: Call;
  private save: (batches: Batch[]) => void;
  private pending = new Set<string>();
  private visible = true;
  constructor(batches: Batch[], call: Call, save: (batches: Batch[]) => void) {
    this.batches = batches;
    this.call = call;
    this.save = save;
  }
  private commit(next: Batch[]) {
    // Never send until the request and its exact inputs have been persisted.
    this.save(next);
    this.batches = next;
  }
  add(batch: Batch) { this.commit([batch, ...this.batches]); }
  setPauseOnLeave(id: string, enabled: boolean) {
    this.update(id, b => ({ ...b, pauseOnLeave: enabled }));
  }
  setVisible(visible: boolean) {
    if (!visible) {
      this.visible = false;
      // An in-flight create may still be refused and return to the queue.
      const next = this.batches.map(b => b.pauseOnLeave && !b.paused && b.jobs.some(j => j.status === "queued" || j.status === "submitting")
        ? { ...b, paused: true } : b);
      if (next.some((b, i) => b !== this.batches[i])) {
        this.batches = next;
        this.save(next);
      }
    } else {
      this.visible = true;
    }
  }
  private update(id: string, change: (b: Batch) => Batch) {
    this.commit(this.batches.map(b => b.id === id ? change(b) : b));
  }
  pause(id: string, paused: boolean) { this.update(id, b => ({ ...b, paused })); }
  cancelRemaining(id: string) {
    this.update(id, b => ({ ...b, paused: false, jobs: b.jobs.map(j => j.status === "queued" ? { ...j, status: "cancelled" } : j) }));
  }
  confirmDuration(id: string, taskId: string, seconds: number) {
    this.update(id, b => {
      const i = b.jobs.findIndex(j => j.status === "queued");
      const prev = b.jobs[i - 1];
      if (!b.chain?.target || !prev || prev.status !== "done" || prev.taskId !== taskId ||
          !Number.isFinite(seconds) || seconds <= 0) throw Error("请核对最新片段和时长");
      if (seconds >= b.chain.target) return { ...b, jobs: b.jobs.slice(0, i) };
      return { ...b, jobs: b.jobs.map((j, index) => index === i ? { ...j, extendId: taskId } : j) };
    });
  }
  retry(id: string, requestId?: string) {
    this.update(id, b => ({ ...b, jobs: b.jobs.map(j => (!requestId || j.requestId === requestId) && j.status === "failed" && !j.submitted ? {
      ...j, requestId: crypto.randomUUID(), status: "queued", taskId: undefined, error: undefined, assetIds: [],
      attempts: [...(j.attempts ?? []), { requestId: j.requestId, taskId: j.taskId, error: j.error }],
    } : j) }));
  }
  resumeChain(id: string) {
    this.update(id, b => {
      if (!b.chain || b.jobs.some(j => active(j) || (j.status === "cancelled" && j.taskId)))
        throw Error("请先核对已提交的续接任务");
      return { ...b, paused: false, jobs: b.jobs.map(j => j.status === "cancelled" ? { ...j, status: "queued" } : j) };
    });
  }
  private finish(id: string, job: Job, pause = false) {
    this.update(id, b => {
      let jobs = b.jobs.map(j => j.requestId === job.requestId ? job : j);
      const i = jobs.indexOf(job);
      if (b.chain?.target && job.status === "done" && job.durationMs && i >= 0) {
        if (job.durationMs >= b.chain.target * 1000) jobs = jobs.slice(0, i + 1);
        else if (jobs[i + 1]?.status === "queued") jobs[i + 1] = { ...jobs[i + 1], extendId: job.taskId };
      }
      return { ...b, paused: b.paused || pause, jobs };
    });
  }
  async check(b: Batch, j: Job, id = j.taskId) {
    if (!id || this.pending.has(j.requestId)) return;
    this.pending.add(j.requestId);
    try {
      const task = await this.call<Task>(j.studioProtocol ? "studio_get" : "task_get", { id });
      if (task.id !== id || !matchesJob(j, task, b) || this.batches.some(batch => batch.jobs.some(other =>
        other.requestId !== j.requestId && other.taskId === id))) throw Error("任务与当前行不匹配或已关联其他行");
      const next = received(j, task);
      if (JSON.stringify(next) !== JSON.stringify(j))
        this.finish(b.id, next);
    } catch (e) {
      this.finish(b.id, { ...j, status: j.status === "download_pending" ? j.status : "needs_review", error: String(e) });
    } finally { this.pending.delete(j.requestId); }
  }
  async recover(b: Batch, j: Job, decision?: string) {
    const current = this.batches.find(x => x.id === b.id)?.jobs.find(x => x.requestId === j.requestId);
    if (!j.taskId || current?.status !== j.status || this.pending.has(j.requestId)) return;
    if (decision ? j.status !== "waiting_approval" || !j.approval : j.status !== "download_pending") return;
    this.pending.add(j.requestId);
    try {
      const task = await this.call<Task>(decision ? "studio_approve" : "studio_redownload", decision ?
        { id: j.taskId, approvalId: j.approval?.approvalId, decision } : { id: j.taskId });
      if (!matchesJob(j, task, b)) throw Error("恢复结果与当前任务不匹配");
      this.finish(b.id, received(j, task));
    } finally { this.pending.delete(j.requestId); }
  }
  async cancel(b: Batch, j: Job) {
    if (!active(j) || !j.taskId) return;
    if (this.pending.has(j.requestId)) throw Error("正在核对任务状态，请稍后再取消");
    this.pending.add(j.requestId);
    try {
      if (await this.call<boolean>("studio_cancel", { id: j.taskId }))
        this.finish(b.id, { ...j, status: "cancelled" });
    } finally { this.pending.delete(j.requestId); }
  }
  private async send(b: Batch, j: Job) {
    this.finish(b.id, j);
    this.pending.add(j.requestId);
    try {
      const task = await this.call<Task>("studio_create", {
        accountId: j.accountId, kind: j.kind, prompt: j.prompt, requestId: j.requestId,
        referenceIds: j.referenceIds, extendId: j.extendId, batchId: b.id, project: b.project,
      });
      this.finish(b.id, matchesJob(j, task, b) ? received(j, task) : { ...j, status: "needs_review", error: "返回任务不匹配" });
    } catch (e) {
      // Only known pre-dispatch refusals can be retried. Transport failures may have sent a message.
      const message = e instanceof Error ? e.message : String(e);
      // Only a confirmed pre-claim refusal may return to the queue with the same request ID.
      if (message === "提交前失败 · 已达到工作台并发上限" || message === "提交前失败 · 工作台已暂停派发") {
        this.finish(b.id, { ...j, status: "queued", error: message.slice("提交前失败 · ".length) });
        return;
      }
      const refused = /^(指定账号繁忙|账号繁忙|没有空闲的已登录 Muse 账号|指定 Muse 账号不可用或未登录|原账号视频额度冷却中|仅可使用原账号续接|续接需要原话题的最新视频|缺少源视频|参考图超过|单次最多 6 张参考图|busy$)/i.test(message);
      const before = message.startsWith("提交前失败 · ");
      this.finish(b.id, { ...j, error: message, status: before || refused ? "failed" : "needs_review" },
        !before || /繁忙|接管|暂停|冷却|登录|代理|额度/.test(message));
    } finally { this.pending.delete(j.requestId); }
  }
  async tick(accounts: string[]) {
    const work: Promise<void>[] = [];
    const busy = new Set<string>();
    let slots = accounts.length;
    for (const b of this.batches) for (const j of b.jobs) {
      if (!active(j)) continue;
      busy.add(j.accountId);
      slots--;
      if (j.taskId) work.push(this.check(b, j));
    }
    for (const b of this.batches) {
      if ((!this.visible && b.pauseOnLeave) || b.paused || slots <= 0) continue;
      const i = b.jobs.findIndex(j => j.status === "queued");
      if (i < 0) continue;
      const j = b.jobs[i];
      const prev = b.jobs[i - 1];
      if (b.chain && i && (prev.status !== "done" || !prev.taskId || (b.chain.target && !j.extendId && !prev.durationMs))) continue;
      const accountId = j.accountId || b.accounts.find(a => accounts.includes(a) && !busy.has(a)) || "";
      if ((b.accounts.length && !accountId) || (accountId && !accounts.includes(accountId)) || busy.has(accountId)) continue;
      busy.add(accountId);
      slots--;
      work.push(this.send(b, { ...j, status: "submitting", accountId, extendId: b.chain && i ? prev.taskId : j.extendId }));
    }
    await Promise.all(work);
  }
}
