import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check, Download, FileUp, Film, ImagePlus, Images, Layers, ListOrdered,
  Pause, Play, Plus, RefreshCw, RotateCcw, Save, Trash2, X,
} from "lucide-react";
import { Button } from "./Button";
import { getLanguage } from "../i18n";
import { productionMessage, text } from "./productionLanguage";
import { blankRow, checkRow, maxJobs, parseRows, promptError, type Kind, type Row } from "./studioImport";
import {
  active, exportBatch, labels, makeBatch, matchesJob, queueKey, referenceKey, restoreQueue, StudioQueue,
  type Asset, type Batch, type Call, type Job, type Task,
} from "./studioQueue";
import "./studio.css";
import { ImageStage } from "./ImageStage";
import { AssetImage } from "./AssetImage";

type Accounts = { uuid: string; alias: string }[];
const workspace: Call = (action, args) => invoke("board_workspace", { action, args });
const draftKey = "muse-board.studio.draft.v1";
const imageTypes = ["image/png", "image/jpeg", "image/webp"];
const isImage = (a: Asset) => a.mimeType.startsWith("image/");
const canReference = (a: Asset) => imageTypes.includes(a.mimeType) && a.sizeBytes <= 20 * 1024 * 1024;
const isVideo = (a: Asset) => a.mimeType.startsWith("video/");
const assetName = (a: Asset) => a.name + " · " + a.id.slice(-8);
const accountName = (accounts: Accounts, id: string) => accounts.find(a => a.uuid === id)?.alias || id || text("自动", "Auto");
const report = (e: unknown) => e instanceof Error ? e.message : String(e);
type Run = (action: () => unknown) => void;
const englishStatuses: Record<keyof typeof labels, string> = {
  queued: "Queued", submitting: "Submitting", submitted: "Submitted", running: "Generating",
  waiting_approval: "Awaiting approval", needs_review: "Needs review", download_pending: "Pending download",
  done: "Archived", failed: "Failed", cancelled: "Cancelled",
};
function statusLabel(status: string) {
  const key = status as keyof typeof labels;
  return Object.hasOwn(labels, key) ? text(labels[key], englishStatuses[key]) : status;
}

function Pages<T>({ items, render }: { items: T[]; render: (x: T, i: number) => ReactNode }) {
  const [page, setPage] = useState(0);
  const last = Math.ceil(items.length / 20) - 1;
  const current = Math.max(0, Math.min(last, page));
  return <>
    {last > 0 && <div className="st-bar">
      <Button disabled={!current} onClick={() => setPage(current - 1)}>{text("上一页", "Previous")}</Button>
      {current + 1} / {last + 1}
      <Button disabled={current === last} onClick={() => setPage(current + 1)}>{text("下一页", "Next")}</Button>
    </div>}
    {items.slice(current * 20, current * 20 + 20).map((x, i) => render(x, current * 20 + i))}
  </>;
}

function KindSelect({ value, change }: { value: string; change: (kind: Kind) => void }) {
  return <select aria-label={text("生成类型", "Output type")} value={value} onChange={e => change(e.target.value as Kind)}>
    {value !== "image" && value !== "video" && <option disabled value={value}>{value}</option>}
    <option value="image">{text("图片", "Image")}</option><option value="video">{text("视频", "Video")}</option>
  </select>;
}

function ImageSelect({ images, value, choose }: { images: Asset[]; value: string; choose: (id: string) => void }) {
  return <select aria-label={text("参考图", "Reference image")} value={value} onChange={e => choose(e.target.value)}>
    <option value="">{text("选择参考图", "Choose a reference image")}</option>
    {value && !images.some(a => a.id === value) && <option value={value}>{value}</option>}
    {images.map(a => <option key={a.id} value={a.id}>{assetName(a)}</option>)}
  </select>;
}

async function upload(file: File) {
  if (!imageTypes.includes(file.type) || !file.size || file.size > 20 * 1024 * 1024)
    throw Error("请选择 20 MB 以内的 PNG、JPEG 或 WebP 图片");
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const preview = new Image();
  preview.src = url;
  await preview.decode();
  // Keep the full-resolution file in the archive, never in the draft or queue.
  const thumb = document.createElement("canvas");
  const scale = Math.min(1, 220 / Math.max(preview.naturalWidth, preview.naturalHeight));
  thumb.width = Math.max(1, Math.round(preview.naturalWidth * scale));
  thumb.height = Math.max(1, Math.round(preview.naturalHeight * scale));
  thumb.getContext("2d")?.drawImage(preview, 0, 0, thumb.width, thumb.height);
  const asset = await workspace<Asset>("studio_reference", { name: file.name, data: url.split(",")[1], mimeType: file.type });
  return { asset, thumbnail: thumb.toDataURL("image/webp") };
}

function Delivery({ asset, run }: { asset: Asset; run: Run }) {
  const [url, setUrl] = useState("");
  return <>
    {asset.sizeBytes <= 20 * 1024 * 1024 && [...imageTypes, "image/gif", "video/mp4", "video/webm"].includes(asset.mimeType) && <Button onClick={() => run(async () =>
      setUrl(url ? "" : await workspace<string>("asset_preview", { id: asset.id })))}>{url ? text("收起预览", "Hide preview") : text("预览", "Preview")}</Button>}
    <Button onClick={() => run(async () => {
      await workspace("asset_export", { id: asset.id });
      await workspace("asset_reveal_export", {});
    })}><Download />{text("下载副本", "Download copy")}</Button>
    {url && (isImage(asset) ? <img className="st-preview" alt={asset.name} src={url} /> : <video className="st-preview" controls src={url} />)}
  </>;
}

function downloadCsv(batch: Batch) {
  const url = URL.createObjectURL(new Blob([exportBatch(batch)], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "studio-" + batch.id + ".csv";
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Review({ batch, job, queue, run }: { batch: Batch; job: Job; queue: StudioQueue; run: Run }) {
  const [tasks, setTasks] = useState<Task[]>();
  const [id, setId] = useState("");
  if (job.taskId) return <Button onClick={() => run(() => queue.check(batch, job))}>{text("重新核对", "Check again")}</Button>;
  return <div className="st-stack">
    <div className="st-bar">
      <Button onClick={() => run(async () => {
        const list = await workspace<Task[]>("task_list", {});
        setTasks(list.filter(t => matchesJob(job, t, batch) && !queue.batches.some(b => b.jobs.some(j => j.taskId === t.id))));
        setId("");
      })}>{text("查找对应任务", "Find matching tasks")}</Button>
      <small>{text(`请求 ${job.requestId} · 核对前不会重发`, `Request ${job.requestId} · Will not resend until verified`)}</small>
    </div>
    {tasks && (tasks.length ? <div className="st-bar">
      <select aria-label={text("待关联任务", "Task to link")} value={id} onChange={e => setId(e.target.value)}>
        <option value="">{text("请核对账号和任务编号", "Check the account and task ID")}</option>
        {tasks.map(t => <option key={t.id} value={t.id}>{t.accountId} · {t.id} · {statusLabel(t.status)}</option>)}
      </select>
      <Button disabled={!id} onClick={() => run(() => queue.check(batch, job, id))}>{text("确认关联", "Confirm link")}</Button>
    </div> : <small>{text("暂无匹配任务，请在原会话核对后再查询。", "No matching tasks. Check the original conversation before searching again.")}</small>)}
  </div>;
}

function Pending({ queue, accounts, run, refresh }: { queue: StudioQueue; accounts: Accounts; run: Run; refresh: () => void }) {
  const [rows, setRows] = useState<Task[]>();
  const [busy, setBusy] = useState(false);
  async function load() {
    const tasks = await workspace<Task[]>("studio_pending", {});
    setRows(tasks.filter(t => !queue.batches.some(b => b.jobs.some(j => j.taskId === t.id &&
      (j.status === "waiting_approval" || j.status === "download_pending")))));
  }
  function recover(t: Task, decision?: string) {
    run(async () => {
      setBusy(true);
      try {
        const result = await workspace<Task>(decision ? "studio_approve" : "studio_redownload", decision
          ? { id: t.id, approvalId: t.approval?.approvalId, decision } : { id: t.id });
        await load(); refresh();
        if (result.result?.error) throw Error(result.result.error);
      } finally { setBusy(false); }
    });
  }
  return <div className="st-stack">
    <div className="st-bar">
      <Button disabled={busy} onClick={() => run(load)}><RefreshCw />{text("查找队列外的待下载和审批任务", "Find downloads and approvals outside the queue")}</Button>
      {rows?.length === 0 && <small>{text("没有其他待处理任务", "No other pending tasks")}</small>}
    </div>
    {rows?.map(t => <div className="st-card st-stack" key={t.id}>
      <strong>{accountName(accounts, t.accountId)} · {t.id}</strong>
      <p>{t.prompt}</p>
      {t.approval && <p>{productionMessage(t.approval.summary)}</p>}
      <div className="st-bar">
        {t.approval?.options.filter(o => !/always/i.test(o.decision)).map(o =>
          <Button key={o.decision} disabled={busy} onClick={() => recover(t, o.decision)}>{productionMessage(o.label)}</Button>)}
        {!!t.downloadPending?.length && <Button disabled={busy} onClick={() => recover(t)}>{text("仅重新下载", "Retry download only")}</Button>}
      </div>
    </div>)}
  </div>;
}

function QueueView({ queue, accounts, assets, run, pick, reuse }: {
  queue: StudioQueue; accounts: Accounts; assets: Asset[]; run: Run;
  pick: (a: Asset, taskId: string) => void; reuse: (j: Job) => void;
}) {
  const [id, setId] = useState("");
  const [filter, setFilter] = useState("");
  const [duration, setDuration] = useState("");
  const b = queue.batches.find(x => x.id === id) ?? queue.batches[0];
  if (!b) return <p className="st-muted">{text("还没有创作任务。填写提示词或导入批次后，在这里跟踪进度。", "No tasks yet. Enter a prompt or import a batch to track progress here.")}</p>;
  const next = b.jobs.findIndex(j => j.status === "queued");
  const prev = b.jobs[next - 1];
  const latest = b.jobs.filter(j => j.status === "done").at(-1);
  const missing = b.accounts.filter(a => !accounts.some(x => x.uuid === a));
  return <div className="st-stack">
    <div className="st-bar">
      <select aria-label={text("历史批次", "Batch history")} value={b.id} onChange={e => { setId(e.target.value); setFilter(""); setDuration(""); }}>
        {queue.batches.map(x => <option key={x.id} value={x.id}>
          {x.project || x.jobs[0].prompt.slice(0, 18)} · {new Date(x.created).toLocaleString(getLanguage())} · {x.id.slice(-6)}
        </option>)}
      </select>
      {next >= 0 && <>
        <Button onClick={() => run(() => queue.pause(b.id, !b.paused))}>
          {b.paused ? <><Play />{text("继续排队", "Resume queue")}</> : <><Pause />{text("暂停排队", "Pause queue")}</>}
        </Button>
        <Button onClick={() => run(() => queue.cancelRemaining(b.id))}>{text("取消剩余", "Cancel remaining")}</Button>
      </>}
      <Button onClick={() => downloadCsv(b)}><Download />{text("导出 CSV", "Export CSV")}</Button>
      {b.jobs.some(j => j.status === "failed") && <Button onClick={() => run(() => queue.retry(b.id))}><RotateCcw />{text("只重试失败项", "Retry failed only")}</Button>}
      {b.chain && b.jobs.some(j => j.status === "cancelled" && !j.taskId) &&
        <Button disabled={b.jobs.some(active)} onClick={() => run(() => queue.resumeChain(b.id))}>{text("继续未提交的续接步骤", "Resume unsent steps")}</Button>}
      {b.jobs.some(j => j.status === "done" && j.assetIds.length > 0) &&
        <Button onClick={() => run(async () => {
          const ids = new Set(b.jobs.filter(j => j.status === "done").flatMap(j => j.assetIds));
          for (const id of ids) await workspace("asset_export", { id });
          await workspace("asset_reveal_export", {});
        })}><Download />{text("导出成品并打开目录", "Export results and open folder")}</Button>}
    </div>
    <div className="st-bar">
      <Button variant="link" aria-pressed={!filter} onClick={() => setFilter("")}>{text("全部", "All")} {b.jobs.length}</Button>
      {Object.keys(labels).map(key => {
        const n = b.jobs.filter(j => j.status === key).length;
        return n > 0 && <Button key={key} variant="link" aria-pressed={filter === key}
          onClick={() => setFilter(key)}>{statusLabel(key)} {n}</Button>;
      })}
    </div>
    {(next >= 0 || b.jobs.some(j => j.status === "submitting")) && <>
      <label><input type="checkbox" checked={!!b.pauseOnLeave}
        onChange={e => { const checked = e.currentTarget.checked; run(() => queue.setPauseOnLeave(b.id, checked)); }} />
        {text("离开创作台时暂停", "Pause this batch when leaving Studio")}</label>
      <small>{b.paused ? text("已暂停新派发，仍会查询在途任务。", "The queue is paused. Tasks in progress are still being checked.") :
        b.pauseOnLeave ? text("返回后需手动继续排队。", "Resume manually when you return.") :
        text("切换页面后，本批次会继续派发。", "This batch continues in the background.")}</small>
    </>}
    {filter && !b.jobs.some(j => j.status === filter) && <p>{text("当前状态下已无任务，请切回全部查看。", "No tasks have this status. Select All to see every task.")}</p>}
    {missing.length > 0 && <p role="alert">{text("账号不可用，固定任务不会改派", "Accounts unavailable. Assigned tasks will not be reassigned.")} · {missing.join(text("、", ", "))}</p>}
    {b.selected && <p>{text(`已采用 ${b.selected.assetId} · 来源任务 ${b.selected.taskId}，其余候选保留为草稿。`,
      `Selected ${b.selected.assetId} from task ${b.selected.taskId}. Other candidates remain drafts.`)}</p>}
    {b.chain && <p>{text("原片任务", "Source task")} {b.chain.taskId} · {b.chain.target
      ? text(`目标约 ${b.chain.target} 秒`, `Target about ${b.chain.target} s`)
      : text(`${b.chain.steps} 步续接`, `Extension steps · ${b.chain.steps}`)}</p>}
    {b.chain && <div className="st-bar">
      <Button onClick={() => run(() => workspace("asset_open", { id: b.chain!.assetId }))}>{text("打开原片", "Open original video")}</Button>
      {latest && <Button onClick={() => run(() => workspace("asset_open", { id: latest.assetIds.at(-1) }))}>{text(`最新片段 · 第 ${latest.copy} 步`, `Latest clip · Step ${latest.copy}`)}</Button>}
      {latest?.durationMs && <small>{latest.durationMs / 1000} {text("秒", "s")}</small>}
      {b.chain.target && latest?.durationMs && latest.durationMs >= b.chain.target * 1000 && <small>{text("已达到目标时长", "Target duration reached")}</small>}
      {b.chain.target && latest?.copy === b.chain.steps && (latest.durationMs ?? 0) < b.chain.target * 1000 && <small>{text("已达步数上限，未确认达到目标时长", "Step limit reached. The target duration is still unconfirmed.")}</small>}
    </div>}
    {b.chain && prev && prev.status !== "done" && <small>{text("等待上一步归档，后续片段不会提前生成。", "The next clip will start once the previous one is archived.")}</small>}
    {b.chain?.target && prev?.status === "done" && !b.jobs[next].extendId && <div className="st-bar">
      <label>{text("核对最新片段时长（秒）", "Confirm latest clip duration (seconds)")}<input type="number" min="0" value={duration} onChange={e => setDuration(e.target.value)} /></label>
      <Button disabled={!(Number(duration) > 0)} onClick={() => run(() => {
        queue.confirmDuration(b.id, prev.taskId!, Number(duration)); setDuration("");
      })}>{Number(duration) >= b.chain.target ? text("达到目标，结束续接", "Target reached. Finish extension") : text("确认时长并续接", "Confirm duration and extend")}</Button>
    </div>}
    <Pages key={b.id + filter} items={b.jobs.filter(j => !filter || j.status === filter)} render={j =>
      <div className="st-job st-stack" key={j.requestId}>
        <div className="st-bar">
          <strong>{b.chain ? text(`第 ${j.copy} 步`, `Step ${j.copy}`) : text(`行 ${j.line} · 第 ${j.copy} 次`, `Row ${j.line} · Copy ${j.copy}`)}</strong>
          <span className="st-muted">{j.kind === "image" ? text("图片", "Image") : text("视频", "Video")} · {accountName(accounts, j.accountId)}</span>
          <span data-status={j.status}>{statusLabel(j.status)}</span>
          {j.taskId && <small>{j.taskId}</small>}
        </div>
        <p>{j.prompt}</p>
        {j.error && <p role="alert">{productionMessage(j.error)}</p>}
        {j.status === "needs_review" && <Review batch={b} job={j} queue={queue} run={run} />}
        {j.status === "download_pending" && <div className="st-bar">
          <Button onClick={() => run(() => queue.recover(b, j))}><Download />{text("仅重新下载", "Retry download only")}</Button>
          <Button onClick={() => run(() => queue.check(b, j))}>{text("重新核对", "Check again")}</Button>
          <small>{text("保留原请求和已下载文件，不重新生成。", "Keeps the original request and saved files. No new generation.")}</small>
        </div>}
        {j.status === "waiting_approval" && j.approval && <div className="st-bar">
          <p>{productionMessage(j.approval.summary)}</p>
          {j.approval.options.filter(o => !/always/i.test(o.decision)).map(o => <Button key={o.decision}
            onClick={() => run(() => queue.recover(b, j, o.decision))}>{productionMessage(o.label)}</Button>)}
        </div>}
        <div className="st-bar">
          {active(j) && j.taskId && !j.submitted && <Button onClick={() => run(() => queue.cancel(b, j))}>{text("取消任务", "Cancel task")}</Button>}
          {active(j) && j.submitted && <small>{text("已提交，停止后续排队不会撤回本次请求。", "Already submitted. Stopping the queue will not cancel this request.")}</small>}
          {j.status === "failed" && <Button onClick={() => run(() => queue.retry(b.id, j.requestId))}><RotateCcw />{text("重试此项", "Retry this task")}</Button>}
          <Button onClick={() => reuse(j)}>{text("复用提示词", "Reuse prompt")}</Button>
          {j.status === "done" && j.assetIds.map(id => {
            const a = assets.find(x => x.id === id);
            const used = queue.batches.some(x => x.selected?.taskId === j.taskId && x.selected?.assetId === id);
            return <div key={id} className="st-bar">
              <Button onClick={() => run(() => workspace("asset_open", { id }))}>{a?.name || id} · {text("打开", "Open")}</Button>
              {a && <Delivery asset={a} run={run} />}
              {a && (canReference(a) || isVideo(a)) && <Button onClick={() => pick(a, j.taskId!)}>
                {isVideo(a) ? text("续接视频", "Extend video") : used ? text("已采用 · 再制作", "Selected · Create again") : text("选稿", "Select image")}
              </Button>}
            </div>;
          })}
        </div>
      </div>} />
  </div>;
}

function Selection({ asset, taskId, accounts, run, start, close }: {
  asset: Asset; taskId: string; accounts: Accounts; run: Run; start: (b: Batch) => void; close: () => void;
}) {
  const video = isVideo(asset);
  const [kind, setKind] = useState<Kind>("video");
  const [prompt, setPrompt] = useState("");
  const [owner, setOwner] = useState(asset.accountUuid ?? "");
  const [plan, setPlan] = useState("steps");
  const [value, setValue] = useState("1");
  const [sourceSeconds, setSourceSeconds] = useState("");
  const [custom, setCustom] = useState(false);
  const [source, setSource] = useState<Task>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!video || !taskId) return;
    let live = true;
    workspace<Task>(asset.studioProtocol ? "studio_source" : "task_get", { id: taskId }).then(t => {
      if (!live) return;
      if (t.caller && !t.studioProtocol) setError("该视频没有独立 Studio 会话，无法安全续接。");
      else if (t.id !== taskId || t.status !== "done" || t.assetIds?.length !== 1 || t.assetIds[0] !== asset.id ||
          (asset.accountUuid && t.accountId !== asset.accountUuid)) setError("无法确认视频与原任务、原账号的关联");
      else {
        setSource(t); setOwner(t.accountId);
        const ms = t.result?.media?.at(-1)?.durationMs;
        if (ms) setSourceSeconds(String(ms / 1000));
      }
    }).catch(e => { if (live) setError(report(e)); });
    return () => { live = false; };
  }, [asset, taskId, video]);
  const target = plan === "target";
  const instructions = video && !custom ? text("从原视频最后一帧自然续接，保持主体、镜头与声音连贯，保留原片并返回包含新片段的完整视频。", "Continue naturally from the last frame, keeping the subject, camera movement and audio consistent. Keep the original footage and return the complete video including the new clip.") : prompt;
  const invalid = (video && (!taskId ? text("缺少原任务编号，无法续接", "The original task ID is missing. This video cannot be extended.") : error || (!source && text("正在核对源视频…", "Checking source video…")))) ||
    ((owner || video) && !accounts.some(a => a.uuid === owner) && text("原账号不可用", "The original account is unavailable.")) ||
    (video && (!Number.isInteger(+value) || +value < 1 || +value > (target ? 60 : 6)) && text("请核对续接计划", "Check the extension plan.")) ||
    (video && source?.studioProtocol && !source.result?.media?.at(-1)?.durationMs && text("原片时长未知，无法验证续接", "The original duration is unknown. The extension cannot be verified.")) ||
    (video && target && (!(+sourceSeconds > 0) || +sourceSeconds >= +value) && text("目标时长须大于原片时长", "The target duration must exceed the original duration.")) || promptError(instructions);
  function submit() {
    if (invalid) return;
    const origin = { taskId, assetId: asset.id };
    const chain = video ? { ...origin, accountId: owner, steps: target ? 6 : +value, target: target ? +value : undefined, sourceMs: +sourceSeconds * 1000 || undefined } : undefined;
    start(makeBatch([{ line: 1, kind, repeat: 1, prompt: instructions, referenceIds: video ? [] : [asset.id] }],
      (video ? text("续接 · ", "Extension · ") : text("选稿 · ", "Selection · ")) + asset.name, owner ? [owner] : [], video ? undefined : origin, chain));
    close();
  }
  return <div className="st-card st-stack">
    <div className="st-bar">
      <strong>{video ? text("续接视频", "Extend video") : text("确认选稿", "Confirm selection")}</strong><span>{assetName(asset)}</span>
      <Button onClick={() => run(() => workspace("asset_open", { id: asset.id }))}>{text("打开原件", "Open original")}</Button>
      <Button variant="icon" aria-label={text("取消选择", "Cancel selection")} onClick={close}><X /></Button>
    </div>
    {video ? <>
      <small>{text(`使用原账号 ${accountName(accounts, owner)} 和原 Studio 会话。仅可续接已归档的最新单个视频。`,
        `Uses the original account ${accountName(accounts, owner)} and Studio session. Only the latest single archived video can be extended.`)}</small>
      <div className="st-bar">
        <select aria-label={text("续接方式", "Extension method")} value={plan} onChange={e => { setPlan(e.target.value); setValue(e.target.value === "steps" ? "1" : "30"); }}>
          <option value="steps">{text("按步数", "By step count")}</option><option value="target">{text("按目标时长", "By target duration")}</option>
        </select>
        {target && <label>{text("原片秒数", "Original duration (seconds)")}<input type="number" readOnly={!!source?.studioProtocol} value={sourceSeconds} onChange={e => setSourceSeconds(e.target.value)} /></label>}
        <label>{target ? text("目标秒数（最多 60）", "Target duration (up to 60 seconds)") : text("步数（1–6）", "Steps (1–6)")}
          <input type="number" min={1} max={target ? 60 : 6} value={value} onChange={e => setValue(e.target.value)} />
        </label>
        <label><input type="checkbox" checked={custom} onChange={e => setCustom(e.target.checked)} />{text("自定义指令", "Custom instructions")}</label>
      </div>
      {target && <small>{text("归档后读取视频时长，达到目标即停，最多续接 6 步。", "Duration is checked after each clip is archived. Extension stops at the target duration or after 6 steps.")}</small>}
    </> : <>
      <small>{text("只有确认的这张图会作为下一步参考。其他候选保留在原批次，不会自动制作。", "Only this image will be used as a reference. Other candidates stay in the original batch and will not run automatically.")}</small>
      <div className="st-bar">
        <KindSelect value={kind} change={setKind} />
        <select aria-label={text("制作账号", "Production account")} value={owner} onChange={e => setOwner(e.target.value)}>
          <option value="">{text("自动选择账号", "Choose account automatically")}</option>
          {accounts.map(a => <option key={a.uuid} value={a.uuid}>{a.alias || a.uuid}</option>)}
        </select>
      </div>
    </>}
    {(!video || custom) && <textarea aria-label={text("下一步指令", "Next instructions")} placeholder={text("描述下一步要制作的内容", "Describe what to create next")} value={prompt} onChange={e => setPrompt(e.target.value)} />}
    <div className="st-bar">
      <Button variant="primary" disabled={!!invalid || !accounts.length} onClick={() => run(submit)}>
        <Check />{video ? text("确认续接", "Confirm extension") : text("确认选稿并继续制作", "Confirm selection and continue")}
      </Button>
      {invalid && <small>{productionMessage(invalid)}</small>}
    </div>
  </div>;
}

type Draft = {
  project: string; pool: string[]; prompt: string; kind: Kind; repeat: string; refs: string[];
  rows: Row[]; raw: string;
};
const empty: Draft = { project: "", pool: [], prompt: "", kind: "image", repeat: "1", refs: [], rows: [], raw: "" };

export function Studio({ accounts, visible, lake = visible !== undefined, reference, consumed }: { visible?: boolean; lake?: boolean; reference?: string; consumed?: () => void; accounts: { uuid: string; alias: string }[] }) {
  const [focus, setFocus] = useState("");
  const [review, check] = useState(false);
  const tabs = [text("创作", "Create"), text("批量", "Batch"), text("队列", "Queue"), text("素材与产物", "Assets and results")];
  const [tab, setTab] = useState(0);
  const [draft, setDraft] = useState<Draft>(empty);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [assets, setAssets] = useState<Asset[]>([]);
  const [choice, setChoice] = useState<{ asset: Asset; taskId: string }>();
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState(false);
  const [revision, refresh] = useState(0);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [queue, setQueue] = useState<StudioQueue>();
  const files = useRef<HTMLInputElement>(null);
  const batchFile = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const ids = JSON.stringify(accounts.map(a => a.uuid));
  const hasWork = batches.some(b => b.jobs.some(j => active(j) || (!b.paused && j.status === "queued")));
  const delivered = batches.reduce((n, b) => n + b.jobs.filter(j => j.status === "done").length, 0);
  const images = useMemo(() => assets.filter(canReference), [assets]);
  const { pool, project, kind, repeat, rows, raw, refs, prompt } = draft;
  const checked = useMemo(() => rows.map(r => checkRow(r, images)), [rows, images]);
  const inputs = checked.filter(x => typeof x !== "string");
  const total = inputs.reduce((sum, row) => sum + row.repeat, 0);
  const bad = rows.length - inputs.length;
  const batch = tab === 1;
  const count = batch ? total : +repeat;
  const invalid = (!accounts.length && text("请先添加可用账号", "Add an available account first.")) ||
    (pool.some(id => !accounts.some(a => a.uuid === id)) && text("所选账号已不可用，请重新选择", "The selected account is unavailable. Choose another.")) ||
    (batch ? (raw.trim() && text("请先解析或清空待导入文本", "Parse or clear the text before continuing.")) || (!rows.length && text("请先添加或导入任务", "Add or import tasks first.")) || (bad > 0 && text(`${bad} 行需要检查`, bad === 1 ? "1 row needs review" : `${bad} rows need review`)) ||
      (total > maxJobs && "每批最多 1000 项") : promptError(prompt) ||
      (refs.length > 6 && "单次最多 6 张参考图") ||
      (refs.some(id => !images.some(a => a.id === id)) && text("参考图不可用，请重新选择", "Reference image unavailable. Choose another.")));

  useEffect(() => {
    let live = true;
    try {
      let stored = localStorage.getItem(queueKey);
      const restored = restoreQueue(stored);
      setBatches(restored);
      setQueue(new StudioQueue(restored, workspace, next => {
        if (!live || localStorage.getItem(queueKey) !== stored) throw Error("队列已在其他窗口变更，请重新打开创作页");
        const json = JSON.stringify(next);
        localStorage.setItem(queueKey, json);
        stored = json;
        setBatches(next);
      }));
    } catch (e) { setError("无法恢复本地队列 · " + report(e)); }
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (visible === false) return;
    try {
      const references = sessionStorage.getItem(referenceKey);
      if (references) {
        show(0);
        change({ refs: JSON.parse(references) });
        sessionStorage.removeItem(referenceKey);
        setNotice("已从素材库载入参考图，请核对后提交。");
      }
    } catch (e) { setError(report(e)); }
  }, [visible]);
  useLayoutEffect(() => {
    try { queue?.setVisible(visible !== false); }
    catch (e) { setError(report(e)); }
  }, [queue, visible]);
  useEffect(() => {
    if (!queue || !hasWork) return;
    let live = true;
    const accountIds: string[] = JSON.parse(ids);
    // A slow account must not block polling or dispatch on another account.
    const tick = () => queue.tick(accountIds).catch(e => {
      clearInterval(timer);
      if (live) setError(report(e));
    });
    const timer = window.setInterval(tick, 1800);
    return () => { live = false; clearInterval(timer); };
  }, [queue, ids, hasWork]);
  useEffect(() => {
    let live = true;
    if (visible === false) return;
    workspace<Asset[]>("asset_list", { details: true }).then(list => {
      if (!live) return;
      setAssets(list);
      if (reference) {
        const source = list.find(a => a.id === reference);
        consumed?.(); check(false);
        if (!source) { setError(text("来源素材已不可用。","The source asset is unavailable.")); return; }
        if (isVideo(source)) { show(3); pick(source, source.taskId || ""); return; }
        show(0); addReference(source.id); setFocus(source.id);
        setNotice("已从素材库载入参考图，请核对后提交。");
      }
    })
      .catch(e => { if (live) setError("读取素材失败 · " + report(e)); });
    return () => { live = false; };
  }, [revision, delivered, visible, reference]);

  async function run(action: () => unknown) {
    setError(""); setNotice("");
    try { await action(); } catch (e) { setError(report(e)); }
  }
  function change(patch: Partial<Draft>) { check(false); setDraft(d => ({ ...d, ...patch })); }
  function edit(i: number, patch: Partial<Row>) {
    change({ rows: rows.map((r, n) => n === i ? { ...r, ...patch } : r) });
  }
  function show(index: number) {
    check(false); setTab(index); setChoice(undefined); setNotice(""); setError("");
    area.current?.scrollTo(0, 0);
  }
  function start(b: Batch) {
    if (!queue) throw Error("队列尚未就绪");
    queue.add(b); show(2);
  }
  function pick(asset: Asset, taskId: string) {
    setChoice({ asset, taskId }); area.current?.scrollTo(0, 0);
  }
  function addReference(id: string) {
    if (!id) return;
    check(false); setFocus(id);
    setDraft(d => ({ ...d, refs: [...new Set([...d.refs, id])] }));
  }
  async function addFiles(list: File[]) {
    if (uploading) return;
    if (!batch && list.length + refs.length > 6) throw Error("单次最多 6 张参考图");
    setUploading(true);
    try {
      for (const file of list) {
        if (/\.(txt|csv)$/i.test(file.name) && batch) {
          change({ rows: parseRows(await file.text(), kind, repeat, file.name), raw: "" });
          continue;
        }
        const { asset: image, thumbnail } = await upload(file);
        setThumbs(prev => ({ ...prev, [image.id]: thumbnail }));
        setAssets(prev => [image, ...prev.filter(a => a.id !== image.id)]);
        if (!batch) addReference(image.id);
        else setNotice("已归档图片，可在每行选择参考图。");
      }
    } finally { setUploading(false); }
  }
  function fromImage(a: Asset) {
    const line = (rows.at(-1)?.line ?? 0) + 1;
    change({ rows: [...rows, { ...blankRow(line, kind, repeat), mode: "reference", reference: a.id }] });
    show(1);
  }
  const outputJobs = useMemo(() => {
    const index = new Map<string, Job>();
    for (const b of batches) for (const j of b.jobs) for (const id of j.assetIds) index.set(id, j);
    return index;
  }, [batches]);
  const open = (id: string) => run(() => workspace("asset_open", { id }));
  const candidates = refs.flatMap(id => images.filter(a => a.id === id));
  const current = candidates.find(a => a.id === focus) ?? candidates[0];
  const canvas = lake && !batch && tab === 0;
  if (visible === false) return null;
  return <main className="mb-main mb-studio">
    <div className="mb-heading">
      <h1>{text("创作工作台", "Creative Studio")}</h1>
      <Button onClick={() => { refresh(n => n + 1); setError(""); }}><RefreshCw />{text("刷新素材", "Refresh assets")}</Button>
    </div>
    <div className="st-bar st-tabs">
      {tabs.map((t, i) => {
        const Icon = [ImagePlus, Layers, ListOrdered, Images][i];
        return <Button key={i} variant="link" aria-pressed={tab === i} onClick={() => show(i)}><Icon />{t}</Button>;
      })}
    </div>
    {error && <div role="alert" className="st-msg">{productionMessage(error)}</div>}
    {notice && <div role="status" className="st-msg">{productionMessage(notice)}</div>}
    <div className={"st-scroll" + (canvas ? " lake-create" : batch && lake ? " lake-batch" : "")} ref={area}>
      {canvas && <section className="lake-canvas" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault(); run(()=>addFiles(Array.from(e.dataTransfer.files)));}}>
        {current ? <>
          <ImageStage current={current} items={candidates} select={setFocus}/>
          <div className="lake-film" onKeyDown={e=>{
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const index = (candidates.indexOf(current) + (e.key === "ArrowLeft" ? -1 : 1) + candidates.length) % candidates.length;
            setFocus(candidates[index].id);
            e.currentTarget.querySelectorAll("button")[index]?.focus();
          }}>{candidates.map(a=><button key={a.id} title={a.name} aria-pressed={a === current} onClick={()=>setFocus(a.id)}><AssetImage id={a.id} name={a.name}/></button>)}</div>
          <small>{current.name} · {text("来源账号", "Source")} {current.accountUuid ? accountName(accounts,current.accountUuid) : "—"}</small>
        </> : <button disabled={uploading} onClick={()=>files.current?.click()}><ImagePlus/><strong>{text("拖入参考图或点击上传","Drop a reference image or click to upload")}</strong><small>{text("也可以直接输入提示词开始创作","Or start with a text prompt")}</small></button>}
      </section>}
      {choice && <Selection key={choice.asset.id} {...choice} accounts={accounts} run={run} start={start} close={() => setChoice(undefined)} />}
      {tab === 2 && queue && <QueueView key={batches[0]?.id} queue={queue} accounts={accounts} run={run} assets={assets} pick={pick}
        reuse={j => { change({ prompt: j.prompt, kind: j.kind, refs: j.referenceIds }); show(0); }} />}
      {tab === 2 && queue && <Pending queue={queue} accounts={accounts} run={run} refresh={() => refresh(n => n + 1)} />}
      {tab === 3 && <div className="st-stack">
        <input aria-label={text("搜索素材", "Search assets")} type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={text("按文件名、素材编号或任务编号搜索", "Search by file name, asset ID or task ID")} />
        {!assets.length && <p className="st-muted">{text("暂无归档素材。上传的参考图和归档产物将显示在这里。", "No archived assets yet. Uploaded references and archived results will appear here.")}</p>}
        <Pages key={search} items={assets.filter(a => (isImage(a) || isVideo(a)) &&
          [a.name, a.id, a.taskId].join(" ").toLowerCase().includes(search.trim().toLowerCase()))} render={a => {
          const linked = outputJobs.get(a.id);
          const taskId = a.taskId || linked?.taskId || "";
          return <div className="st-job st-stack" key={a.id}>
            <div className="st-bar">
              {isImage(a) ? <Images /> : <Film />}<strong>{assetName(a)}</strong>
              <small>{new Date(a.archivedAtMs).toLocaleString(getLanguage())} · {taskId || text("参考素材", "Reference asset")}</small>
            </div>
            <div className="st-bar">
              <Button onClick={() => open(a.id)}>{text("打开原件", "Open original")}</Button>
              <Delivery asset={a} run={run} />
              {isImage(a) && !canReference(a) && <small>{text("仅可复用 20 MB 内的 PNG、JPEG 或 WebP", "Only PNG, JPEG or WebP files up to 20 MB can be reused.")}</small>}
              {canReference(a) && <>
                <Button disabled={uploading || (refs.length >= 6 && !refs.includes(a.id))}
                  onClick={() => { addReference(a.id); show(0); }}>{text("用作参考", "Use as reference")}</Button>
                <Button onClick={() => fromImage(a)}>{text("添加到批次", "Add to batch")}</Button>
              </>}
              {(isVideo(a) || (taskId && canReference(a))) && <Button onClick={() => pick(a, taskId)}>{isVideo(a) ? text("续接视频", "Extend video") : text("选稿", "Select image")}</Button>}
              {(linked || a.prompt) && <Button onClick={() => { change({ prompt: linked?.prompt || a.prompt, kind: isVideo(a) ? "video" : "image" }); show(0); }}>{text("复用提示词", "Reuse prompt")}</Button>}
            </div>
          </div>;
        }} />
      </div>}
      {tab < 2 && <div className="st-stack" onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); run(() => addFiles(Array.from(e.dataTransfer.files))); }}
        onPaste={e => {
          const images = Array.from(e.clipboardData.files).filter(f => f.type.startsWith("image/"));
          if (images.length) { e.preventDefault(); run(() => addFiles(images)); }
        }}>
        <div className="st-bar">
          <input className="st-grow" aria-label={text("项目名称", "Project name")} value={project} onChange={e => change({ project: e.target.value })} placeholder={text("项目名称（可选）", "Project name (optional)")} />
          <Button onClick={() => run(() => { localStorage.setItem(draftKey, JSON.stringify(draft)); setNotice("已保存本机草稿"); })}><Save />{text("保存草稿", "Save draft")}</Button>
          <Button onClick={() => run(() => {
            const saved = localStorage.getItem(draftKey);
            if (!saved) throw Error("还没有保存的草稿");
            const data: Draft = JSON.parse(saved);
            check(false); setDraft(data); setNotice("已载入草稿，确认后再加入队列");
          })}>{text("载入草稿", "Load draft")}</Button>
        </div>
        <div className="st-bar">
          <span className="st-muted">{text("执行账号", "Run with")}</span>
          <Button variant="link" aria-pressed={!pool.length} onClick={() => change({ pool: [] })}>{text("自动", "Auto")}</Button>
          {accounts.map(a => <label key={a.uuid}>
            <input type="checkbox" checked={pool.includes(a.uuid)} onChange={e => change({
              pool: e.target.checked ? [...pool, a.uuid] : pool.filter(id => id !== a.uuid),
            })} />{a.alias || a.uuid}
          </label>)}
        </div>
        <div className="st-bar">
          {batch && <span className="st-muted">{text("导入默认值", "Import defaults")}</span>}
          <KindSelect value={kind} change={kind => change({ kind })} />
          <select aria-label={text("重复次数", "Repetitions")} value={repeat} onChange={e => change({ repeat: e.target.value })}>
            {[1, 2, 3, 4].map(n => <option key={n} value={n}>{text(`生成 ${n} 次`, n === 1 ? "Generate once" : `Generate ${n} times`)}</option>)}
          </select>
          <input hidden multiple type="file" ref={files} accept={imageTypes.join(",")} onChange={e => {
            const list = Array.from(e.target.files ?? []); e.target.value = ""; run(() => addFiles(list));
          }} />
          <Button disabled={uploading} onClick={() => files.current?.click()}><ImagePlus />{uploading ? text("正在归档…", "Archiving…") : text("上传参考图", "Upload reference images")}</Button>
          <small>{text("支持拖放或粘贴，最多 6 张。大尺寸 PNG、JPEG 会缩小上传副本，原件保留在素材库。", "Drop or paste up to 6 images. Large PNG and JPEG files are resized for upload. Originals stay in the asset library.")}</small>
        </div>
        {batch ? <>
          <div className="st-card st-stack">
            <textarea aria-label={text("批量提示词", "Batch prompts")} value={raw} onChange={e => change({ raw: e.target.value })}
              placeholder={text("每行一条提示词，或粘贴以 prompt 开头的 CSV", "Enter one prompt per line or paste CSV starting with prompt")} />
            <div className="st-bar">
              <input hidden type="file" accept=".csv,.txt" ref={batchFile} onChange={e => {
                const file = e.target.files?.[0]; e.target.value = ""; if (file) run(() => addFiles([file]));
              }} />
              <Button disabled={uploading} onClick={() => batchFile.current?.click()}><FileUp />{text("导入 TXT / CSV", "Import TXT / CSV")}</Button>
              <Button disabled={!raw.trim()} onClick={() => run(() => change({ rows: parseRows(raw, kind, repeat), raw: "" }))}>{text("解析文本", "Parse text")}</Button>
              <Button onClick={() => change({ rows: [...rows, blankRow((rows.at(-1)?.line ?? 0) + 1, kind, repeat)] })}><Plus />{text("添加一行", "Add row")}</Button>
            </div>
            <small>{text("导入或解析将替换下方列表。CSV 列为 prompt,kind,mode,reference,repeat，仅 prompt 必填。参考图填写归档 ID 或唯一文件名。", "Importing or parsing replaces the list below. CSV columns are prompt,kind,mode,reference,repeat. Only prompt is required. Use an asset ID or a unique file name for each reference.")}</small>
          </div>
          <Pages items={rows} render={(r, i) => {
            const result = checked[i];
            return <div className="st-job st-stack" key={r.line}>
              <div className="st-bar">
                <strong>{text("行", "Row")} {r.line}</strong>
                <KindSelect value={r.kind} change={kind => edit(i, { kind })} />
                <select aria-label={text("输入模式", "Input mode")} value={r.mode} onChange={e => edit(i, { mode: e.target.value, reference: e.target.value === "text" ? "" : r.reference })}>
                  {!["text", "reference"].includes(r.mode) && <option disabled value={r.mode}>{r.mode}</option>}
                  <option value="text">{text("文字", "Text")}</option><option value="reference">{text("参考图", "Reference image")}</option>
                </select>
                <ImageSelect images={images} value={typeof result === "string" ? r.reference : result.referenceIds[0] ?? ""}
                  choose={reference => edit(i, { reference, mode: reference ? "reference" : "text" })} />
                <label>{text("次数", "Repetitions")}<input aria-label={text(`第 ${r.line} 行次数`, `Row ${r.line} repetitions`)} value={r.repeat} inputMode="numeric" onChange={e => edit(i, { repeat: e.target.value })} /></label>
                <Button variant="icon" aria-label={text(`删除第 ${r.line} 行`, `Delete row ${r.line}`)} onClick={() => change({ rows: rows.filter((_, n) => n !== i) })}><Trash2 /></Button>
              </div>
              <textarea rows={2} aria-label={text(`第 ${r.line} 行提示词`, `Row ${r.line} prompt`)} value={r.prompt} onChange={e => edit(i, { prompt: e.target.value })} />
              {typeof result === "string" && <small role="alert">{productionMessage(result)}</small>}
            </div>;
          }} />
        </> : <>
          <textarea className="st-prompt" aria-label={text("提示词", "Prompt")} value={prompt} onChange={e => change({ prompt: e.target.value })}
            placeholder={kind === "image" ? text("描述画面、构图与风格，或说明如何编辑参考图…", "Describe the scene, composition and style, or how to edit the reference image…") : text("描述主体动作、镜头和节奏，可添加图片作为视频参考…", "Describe the action, camera movement and pacing. You can add reference images…")} />
          <div className="st-bar">
            {!uploading && refs.length < 6 && <ImageSelect value="" images={images.filter(a => !refs.includes(a.id))} choose={addReference} />}
            <small>{prompt.trim().length} / 4000 · {kind === "image"
              ? refs.length ? text("参考图生成图片", "Image to image") : text("文字生成图片", "Text to image")
              : refs.length ? text("参考图生成视频", "Image to video") : text("文字生成视频", "Text to video")}</small>
          </div>
          {refs.map(id => <div className="st-bar" key={id}>
            {thumbs[id] && <img width="100" height="76" style={{ objectFit: "contain" }} src={thumbs[id]} alt={text("参考图预览", "Reference preview")} />}
            <Button onClick={() => open(id)}>{images.find(a => a.id === id)?.name || id} · {text("打开", "Open")}</Button>
            <Button variant="icon" aria-label={text("移除参考图", "Remove reference image")} onClick={() => change({ refs: refs.filter(x => x !== id) })}><X /></Button>
          </div>)}
        </>}
        <div className="st-bar st-submit">
          {lake && review && <div className="lake-check" role="status">
            <strong>{text("校对任务", "Review tasks")} · {count}</strong>
            <p>{text("执行账号", "Run with")} · {pool.length ? pool.map(id=>accountName(accounts,id)).join(", ") : text("自动选择可用账号", "Automatic account selection")}</p>
            <p>{batch ? text("按表格逐行执行，仅提交校验通过的批次。", "Rows run in order after batch validation.") : prompt}</p>
            <Button onClick={()=>check(false)}>{text("返回修改","Edit")}</Button>
          </div>}
          <Button variant="primary" disabled={!!invalid || !queue || uploading} onClick={() => run(() => {
            if (lake && !review) { check(true); return; }
            if (!invalid) start(makeBatch(batch ? inputs : [{ prompt, kind, line: 1, repeat: +repeat, referenceIds: refs }], project, pool));
          })}><Play />{lake && !review ? text("校对任务","Review tasks") : text("加入队列", "Add to queue")}</Button>
          <span>{batch && text(`${rows.length} 行 · `, rows.length === 1 ? "1 row · " : `${rows.length} rows · `)}
            {text(`${count} 项 · 本机素材库`, `${count} ${count === 1 ? "task" : "tasks"} · Local asset library`)}</span>
          {invalid && <small>{productionMessage(invalid)}</small>}
        </div>
      </div>}
    </div>
  </main>;
}
