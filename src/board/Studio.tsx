import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check, Download, FileUp, Film, ImagePlus, Images, Layers, ListOrdered,
  Pause, Play, Plus, RefreshCw, RotateCcw, Save, Trash2, X,
} from "lucide-react";
import { Button } from "./Button";
import { getLanguage } from "../i18n";
import { blankRow, checkRow, maxJobs, parseRows, promptError, type Kind, type Row } from "./studioImport";
import {
  active, exportBatch, labels, makeBatch, matchesJob, queueKey, referenceKey, restoreQueue, StudioQueue,
  type Asset, type Batch, type Call, type Job, type Task,
} from "./studioQueue";
import "./studio.css";

type Accounts = { uuid: string; alias: string }[];
const workspace: Call = (action, args) => invoke("board_workspace", { action, args });
const draftKey = "muse-board.studio.draft.v1";
const imageTypes = ["image/png", "image/jpeg", "image/webp"];
const isImage = (a: Asset) => a.mimeType.startsWith("image/");
const canReference = (a: Asset) => imageTypes.includes(a.mimeType) && a.sizeBytes <= 20 * 1024 * 1024;
const isVideo = (a: Asset) => a.mimeType.startsWith("video/");
const assetName = (a: Asset) => a.name + " · " + a.id.slice(-8);
const accountName = (accounts: Accounts, id: string) => accounts.find(a => a.uuid === id)?.alias || id || "自动";
const report = (e: unknown) => e instanceof Error ? e.message : String(e);
type Run = (action: () => unknown) => void;
const text = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

function Pages<T>({ items, render }: { items: T[]; render: (x: T, i: number) => ReactNode }) {
  const [page, setPage] = useState(0);
  const last = Math.ceil(items.length / 20) - 1;
  const current = Math.max(0, Math.min(last, page));
  return <>
    {last > 0 && <div className="st-bar">
      <Button disabled={!current} onClick={() => setPage(current - 1)}>上一页</Button>
      {current + 1} / {last + 1}
      <Button disabled={current === last} onClick={() => setPage(current + 1)}>下一页</Button>
    </div>}
    {items.slice(current * 20, current * 20 + 20).map((x, i) => render(x, current * 20 + i))}
  </>;
}

function KindSelect({ value, change }: { value: string; change: (kind: Kind) => void }) {
  return <select aria-label="生成类型" value={value} onChange={e => change(e.target.value as Kind)}>
    {value !== "image" && value !== "video" && <option disabled value={value}>{value}</option>}
    <option value="image">图片</option><option value="video">视频</option>
  </select>;
}

function ImageSelect({ images, value, choose }: { images: Asset[]; value: string; choose: (id: string) => void }) {
  return <select aria-label="参考图" value={value} onChange={e => choose(e.target.value)}>
    <option value="">选择参考图</option>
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
    {asset.sizeBytes <= 20 * 1024 * 1024 && <Button onClick={() => run(async () =>
      setUrl(url ? "" : await workspace<string>("asset_preview", { id: asset.id })))}>{url ? "收起预览" : "预览"}</Button>}
    <Button onClick={() => run(async () => {
      await workspace("asset_export", { id: asset.id });
      await workspace("asset_reveal_export", {});
    })}><Download />下载副本</Button>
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
  if (job.taskId) return <Button onClick={() => run(() => queue.check(batch, job))}>重新核对</Button>;
  return <div className="st-stack">
    <div className="st-bar">
      <Button onClick={() => run(async () => {
        const list = await workspace<Task[]>("task_list", {});
        setTasks(list.filter(t => matchesJob(job, t, batch) && !queue.batches.some(b => b.jobs.some(j => j.taskId === t.id))));
        setId("");
      })}>查找对应任务</Button>
      <small>请求 {job.requestId} · 核对前不会重发</small>
    </div>
    {tasks && (tasks.length ? <div className="st-bar">
      <select aria-label="待关联任务" value={id} onChange={e => setId(e.target.value)}>
        <option value="">请核对账号和任务编号</option>
        {tasks.map(t => <option key={t.id} value={t.id}>{t.accountId} · {t.id} · {t.status}</option>)}
      </select>
      <Button disabled={!id} onClick={() => run(() => queue.check(batch, job, id))}>确认关联</Button>
    </div> : <small>暂无匹配任务，请在原会话核对后再查询。</small>)}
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
      {t.approval && <p>{t.approval.summary}</p>}
      <div className="st-bar">
        {t.approval?.options.filter(o => !/always/i.test(o.decision)).map(o =>
          <Button key={o.decision} disabled={busy} onClick={() => recover(t, o.decision)}>{o.label}</Button>)}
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
  if (!b) return <p className="st-muted">还没有创作任务。填写提示词或导入批次后，在这里跟踪进度。</p>;
  const next = b.jobs.findIndex(j => j.status === "queued");
  const prev = b.jobs[next - 1];
  const latest = b.jobs.filter(j => j.status === "done").at(-1);
  const missing = b.accounts.filter(a => !accounts.some(x => x.uuid === a));
  return <div className="st-stack">
    <div className="st-bar">
      <select aria-label="历史批次" value={b.id} onChange={e => { setId(e.target.value); setFilter(""); setDuration(""); }}>
        {queue.batches.map(x => <option key={x.id} value={x.id}>
          {x.project || x.jobs[0].prompt.slice(0, 18)} · {new Date(x.created).toLocaleString()} · {x.id.slice(-6)}
        </option>)}
      </select>
      {next >= 0 && <>
        <Button onClick={() => run(() => queue.pause(b.id, !b.paused))}>
          {b.paused ? <><Play />继续排队</> : <><Pause />暂停排队</>}
        </Button>
        <Button onClick={() => run(() => queue.cancelRemaining(b.id))}>取消剩余</Button>
      </>}
      <Button onClick={() => downloadCsv(b)}><Download />导出 CSV</Button>
      {b.jobs.some(j => j.status === "failed") && <Button onClick={() => run(() => queue.retry(b.id))}><RotateCcw />{text("只重试失败项", "Retry failed only")}</Button>}
      {b.chain && b.jobs.some(j => j.status === "cancelled" && !j.taskId) &&
        <Button disabled={b.jobs.some(active)} onClick={() => run(() => queue.resumeChain(b.id))}>{text("继续未提交的续接步骤", "Resume unsent steps")}</Button>}
      {b.jobs.some(j => j.status === "done" && j.assetIds.length > 0) &&
        <Button onClick={() => run(async () => {
          const ids = new Set(b.jobs.filter(j => j.status === "done").flatMap(j => j.assetIds));
          for (const id of ids) await workspace("asset_export", { id });
          await workspace("asset_reveal_export", {});
        })}><Download />导出成品并打开目录</Button>}
    </div>
    <div className="st-bar">
      <Button variant="link" aria-pressed={!filter} onClick={() => setFilter("")}>全部 {b.jobs.length}</Button>
      {Object.entries(labels).map(([key, label]) => {
        const n = b.jobs.filter(j => j.status === key).length;
        return n > 0 && <Button key={key} variant="link" aria-pressed={filter === key}
          onClick={() => setFilter(key)}>{label} {n}</Button>;
      })}
    </div>
    {next >= 0 && <small>{b.paused ? "已暂停新派发，仍会查询在途任务。" : "离开创作工作台后，未派发任务将暂停。返回队列可继续。"}</small>}
    {filter && !b.jobs.some(j => j.status === filter) && <p>当前状态下已无任务，请切回全部查看。</p>}
    {missing.length > 0 && <p role="alert">账号不可用，固定任务不会改派 · {missing.join("、")}</p>}
    {b.selected && <p>已采用 {b.selected.assetId} · 来源任务 {b.selected.taskId}，其余候选保留为草稿。</p>}
    {b.chain && <p>原片任务 {b.chain.taskId} · {b.chain.target ? "目标约 " + b.chain.target + " 秒" : b.chain.steps + " 步续接"}</p>}
    {b.chain && <div className="st-bar">
      <Button onClick={() => run(() => workspace("asset_open", { id: b.chain!.assetId }))}>打开原片</Button>
      {latest && <Button onClick={() => run(() => workspace("asset_open", { id: latest.assetIds.at(-1) }))}>最新片段 · 第 {latest.copy} 步</Button>}
      {latest?.durationMs && <small>{latest.durationMs / 1000} 秒</small>}
      {b.chain.target && latest?.durationMs && latest.durationMs >= b.chain.target * 1000 && <small>已达到目标时长</small>}
      {b.chain.target && latest?.copy === b.chain.steps && (latest.durationMs ?? 0) < b.chain.target * 1000 && <small>已达步数上限，未确认达到目标时长</small>}
    </div>}
    {b.chain && prev && prev.status !== "done" && <small>等待上一步归档，后续片段不会提前生成。</small>}
    {b.chain?.target && prev?.status === "done" && !b.jobs[next].extendId && <div className="st-bar">
      <label>核对最新片段时长（秒）<input type="number" min="0" value={duration} onChange={e => setDuration(e.target.value)} /></label>
      <Button disabled={!(Number(duration) > 0)} onClick={() => run(() => {
        queue.confirmDuration(b.id, prev.taskId!, Number(duration)); setDuration("");
      })}>{Number(duration) >= b.chain.target ? "达到目标，结束续接" : "确认时长并续接"}</Button>
    </div>}
    <Pages key={b.id + filter} items={b.jobs.filter(j => !filter || j.status === filter)} render={j =>
      <div className="st-job st-stack" key={j.requestId}>
        <div className="st-bar">
          <strong>{b.chain ? "第 " + j.copy + " 步" : "行 " + j.line + " · 第 " + j.copy + " 次"}</strong>
          <span className="st-muted">{j.kind === "image" ? "图片" : "视频"} · {accountName(accounts, j.accountId)}</span>
          <span data-status={j.status}>{labels[j.status]}</span>
          {j.taskId && <small>{j.taskId}</small>}
        </div>
        <p>{j.prompt}</p>
        {j.error && <p role="alert">{j.error}</p>}
        {j.status === "needs_review" && <Review batch={b} job={j} queue={queue} run={run} />}
        {j.status === "download_pending" && <div className="st-bar">
          <Button onClick={() => run(() => queue.recover(b, j))}><Download />{text("仅重新下载", "Retry download only")}</Button>
          <Button onClick={() => run(() => queue.check(b, j))}>重新核对</Button>
          <small>{text("保留原请求和已下载文件，不重新生成。", "Keeps the original request and saved files. No new generation.")}</small>
        </div>}
        {j.status === "waiting_approval" && j.approval && <div className="st-bar">
          <p>{j.approval.summary}</p>
          {j.approval.options.filter(o => !/always/i.test(o.decision)).map(o => <Button key={o.decision}
            onClick={() => run(() => queue.recover(b, j, o.decision))}>{o.label}</Button>)}
        </div>}
        <div className="st-bar">
          {active(j) && j.taskId && !j.submitted && <Button onClick={() => run(() => queue.cancel(b, j))}>取消任务</Button>}
          {active(j) && j.submitted && <small>已提交，停止后续排队不会撤回本次请求。</small>}
          {j.status === "failed" && <Button onClick={() => run(() => queue.retry(b.id, j.requestId))}><RotateCcw />重试此项</Button>}
          <Button onClick={() => reuse(j)}>复用提示词</Button>
          {j.status === "done" && j.assetIds.map(id => {
            const a = assets.find(x => x.id === id);
            const used = queue.batches.some(x => x.selected?.taskId === j.taskId && x.selected?.assetId === id);
            return <div key={id} className="st-bar">
              <Button onClick={() => run(() => workspace("asset_open", { id }))}>{a?.name || id} · 打开</Button>
              {a && <Delivery asset={a} run={run} />}
              {a && (canReference(a) || isVideo(a)) && <Button onClick={() => pick(a, j.taskId!)}>
                {isVideo(a) ? "续接视频" : used ? "已采用 · 再制作" : "选稿"}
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
  const text = video && !custom ? "从原视频最后一帧自然续接，保持主体、镜头与声音连贯，保留原片并返回包含新片段的完整视频。" : prompt;
  const invalid = (video && (!taskId ? "缺少原任务编号，无法续接" : error || (!source && "正在核对源视频…"))) ||
    ((owner || video) && !accounts.some(a => a.uuid === owner) && "原账号不可用") ||
    (video && (!Number.isInteger(+value) || +value < 1 || +value > (target ? 60 : 6)) && "请核对续接计划") ||
    (video && source?.studioProtocol && !source.result?.media?.at(-1)?.durationMs && "原片时长未知，无法验证续接") ||
    (video && target && (!(+sourceSeconds > 0) || +sourceSeconds >= +value) && "目标时长须大于原片时长") || promptError(text);
  function submit() {
    if (invalid) return;
    const origin = { taskId, assetId: asset.id };
    const chain = video ? { ...origin, accountId: owner, steps: target ? 6 : +value, target: target ? +value : undefined, sourceMs: +sourceSeconds * 1000 || undefined } : undefined;
    start(makeBatch([{ line: 1, kind, repeat: 1, prompt: text, referenceIds: video ? [] : [asset.id] }],
      (video ? "续接 · " : "选稿 · ") + asset.name, owner ? [owner] : [], video ? undefined : origin, chain));
    close();
  }
  return <div className="st-card st-stack">
    <div className="st-bar">
      <strong>{video ? "续接视频" : "确认选稿"}</strong><span>{assetName(asset)}</span>
      <Button onClick={() => run(() => workspace("asset_open", { id: asset.id }))}>打开原件</Button>
      <Button variant="icon" aria-label="取消选择" onClick={close}><X /></Button>
    </div>
    {video ? <>
      <small>使用原账号 {accountName(accounts, owner)} 和原 Studio 会话。仅可续接已归档的最新单个视频。</small>
      <div className="st-bar">
        <select aria-label="续接方式" value={plan} onChange={e => { setPlan(e.target.value); setValue(e.target.value === "steps" ? "1" : "30"); }}>
          <option value="steps">按步数</option><option value="target">按目标时长</option>
        </select>
        {target && <label>原片秒数<input type="number" readOnly={!!source?.studioProtocol} value={sourceSeconds} onChange={e => setSourceSeconds(e.target.value)} /></label>}
        <label>{target ? "目标秒数（最多 60）" : "步数（1–6）"}
          <input type="number" min={1} max={target ? 60 : 6} value={value} onChange={e => setValue(e.target.value)} />
        </label>
        <label><input type="checkbox" checked={custom} onChange={e => setCustom(e.target.checked)} />自定义指令</label>
      </div>
      {target && <small>归档后读取视频时长，达到目标即停，最多续接 6 步。</small>}
    </> : <>
      <small>只有确认的这张图会作为下一步参考。其他候选保留在原批次，不会自动制作。</small>
      <div className="st-bar">
        <KindSelect value={kind} change={setKind} />
        <select aria-label="制作账号" value={owner} onChange={e => setOwner(e.target.value)}>
          <option value="">自动选择账号</option>
          {accounts.map(a => <option key={a.uuid} value={a.uuid}>{a.alias || a.uuid}</option>)}
        </select>
      </div>
    </>}
    {(!video || custom) && <textarea aria-label="下一步指令" placeholder="描述下一步要制作的内容" value={prompt} onChange={e => setPrompt(e.target.value)} />}
    <div className="st-bar">
      <Button variant="primary" disabled={!!invalid || !accounts.length} onClick={() => run(submit)}>
        <Check />{video ? "确认续接" : "确认选稿并继续制作"}
      </Button>
      {invalid && <small>{invalid}</small>}
    </div>
  </div>;
}

type Draft = {
  project: string; pool: string[]; prompt: string; kind: Kind; repeat: string; refs: string[];
  rows: Row[]; raw: string;
};
const empty: Draft = { project: "", pool: [], prompt: "", kind: "image", repeat: "1", refs: [], rows: [], raw: "" };
const tabs = ["创作", "批量", "队列", "素材与产物"];

export function Studio({ accounts }: { accounts: { uuid: string; alias: string }[] }) {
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
  const delivered = batches.reduce((n, b) => n + b.jobs.filter(j => j.status === "done").length, 0);
  const images = useMemo(() => assets.filter(canReference), [assets]);
  const { pool, project, kind, repeat, rows, raw, refs, prompt } = draft;
  const checked = useMemo(() => rows.map(r => checkRow(r, images)), [rows, images]);
  const inputs = checked.filter(x => typeof x !== "string");
  const total = inputs.reduce((sum, row) => sum + row.repeat, 0);
  const bad = rows.length - inputs.length;
  const batch = tab === 1;
  const invalid = (!accounts.length && "请先添加可用账号") ||
    (pool.some(id => !accounts.some(a => a.uuid === id)) && "所选账号已不可用，请重新选择") ||
    (batch ? (raw.trim() && "请先解析或清空待导入文本") || (!rows.length && "请先添加或导入任务") || (bad > 0 && bad + " 行需要检查") ||
      (total > maxJobs && "每批最多 1000 项") : promptError(prompt) ||
      (refs.length > 6 && "单次最多 6 张参考图") ||
      (refs.some(id => !images.some(a => a.id === id)) && "参考图不可用，请重新选择"));

  useEffect(() => {
    let live = true;
    try {
      const references = sessionStorage.getItem(referenceKey);
      if (references) {
        change({ refs: JSON.parse(references) });
        sessionStorage.removeItem(referenceKey);
        setNotice("已从素材库载入参考图，请核对后提交。");
      }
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
    if (!queue) return;
    let live = true;
    const accountIds: string[] = JSON.parse(ids);
    // A slow account must not block polling or dispatch on another account.
    const tick = () => queue.tick(accountIds).catch(e => {
      clearInterval(timer);
      if (live) setError(report(e));
    });
    const timer = window.setInterval(tick, 1800);
    void tick();
    return () => { live = false; clearInterval(timer); };
  }, [queue, ids]);
  useEffect(() => {
    let live = true;
    workspace<Asset[]>("asset_list", { details: true }).then(list => { if (live) setAssets(list); })
      .catch(e => { if (live) setError("读取素材失败 · " + report(e)); });
    return () => { live = false; };
  }, [revision, delivered]);

  async function run(action: () => unknown) {
    setError(""); setNotice("");
    try { await action(); } catch (e) { setError(report(e)); }
  }
  function change(patch: Partial<Draft>) { setDraft(d => ({ ...d, ...patch })); }
  function edit(i: number, patch: Partial<Row>) {
    change({ rows: rows.map((r, n) => n === i ? { ...r, ...patch } : r) });
  }
  function show(index: number) {
    setTab(index); setChoice(undefined); setNotice(""); setError("");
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
  return <main className="mb-main mb-studio">
    <div className="mb-heading">
      <h1>创作工作台</h1>
      <Button onClick={() => { refresh(n => n + 1); setError(""); }}><RefreshCw />刷新素材</Button>
    </div>
    <div className="st-bar st-tabs">
      {tabs.map((t, i) => {
        const Icon = [ImagePlus, Layers, ListOrdered, Images][i];
        return <Button key={t} variant="link" aria-pressed={tab === i} onClick={() => show(i)}><Icon />{t}</Button>;
      })}
    </div>
    {error && <div role="alert" className="st-msg">{error}</div>}
    {notice && <div role="status" className="st-msg">{notice}</div>}
    <div className="st-scroll" ref={area}>
      {choice && <Selection key={choice.asset.id} {...choice} accounts={accounts} run={run} start={start} close={() => setChoice(undefined)} />}
      {tab === 2 && queue && <QueueView key={batches[0]?.id} queue={queue} accounts={accounts} run={run} assets={assets} pick={pick}
        reuse={j => { change({ prompt: j.prompt, kind: j.kind, refs: j.referenceIds }); show(0); }} />}
      {tab === 2 && queue && <Pending queue={queue} accounts={accounts} run={run} refresh={() => refresh(n => n + 1)} />}
      {tab === 3 && <div className="st-stack">
        <input aria-label="搜索素材" type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="按文件名、素材编号或任务编号搜索" />
        {!assets.length && <p className="st-muted">暂无归档素材。上传的参考图和归档产物将显示在这里。</p>}
        <Pages key={search} items={assets.filter(a => (isImage(a) || isVideo(a)) &&
          [a.name, a.id, a.taskId].join(" ").toLowerCase().includes(search.trim().toLowerCase()))} render={a => {
          const linked = outputJobs.get(a.id);
          const taskId = a.taskId || linked?.taskId || "";
          return <div className="st-job st-stack" key={a.id}>
            <div className="st-bar">
              {isImage(a) ? <Images /> : <Film />}<strong>{assetName(a)}</strong>
              <small>{new Date(a.archivedAtMs).toLocaleString()} · {taskId || "参考素材"}</small>
            </div>
            <div className="st-bar">
              <Button onClick={() => open(a.id)}>打开原件</Button>
              <Delivery asset={a} run={run} />
              {isImage(a) && !canReference(a) && <small>仅可复用 20 MB 内的 PNG、JPEG 或 WebP</small>}
              {canReference(a) && <>
                <Button onClick={() => { addReference(a.id); show(0); }}>用作参考</Button>
                <Button onClick={() => fromImage(a)}>添加到批次</Button>
              </>}
              {(isVideo(a) || (taskId && canReference(a))) && <Button onClick={() => pick(a, taskId)}>{isVideo(a) ? "续接视频" : "选稿"}</Button>}
              {(linked || a.prompt) && <Button onClick={() => { change({ prompt: linked?.prompt || a.prompt, kind: isVideo(a) ? "video" : "image" }); show(0); }}>复用提示词</Button>}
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
          <input className="st-grow" aria-label="项目名称" value={project} onChange={e => change({ project: e.target.value })} placeholder="项目名称（可选）" />
          <Button onClick={() => run(() => { localStorage.setItem(draftKey, JSON.stringify(draft)); setNotice("已保存本机草稿"); })}><Save />保存草稿</Button>
          <Button onClick={() => run(() => {
            const saved = localStorage.getItem(draftKey);
            if (!saved) throw Error("还没有保存的草稿");
            const data: Draft = JSON.parse(saved);
            setDraft(data); setNotice("已载入草稿，确认后再加入队列");
          })}>载入草稿</Button>
        </div>
        <div className="st-bar">
          <span className="st-muted">执行账号</span>
          <Button variant="link" aria-pressed={!pool.length} onClick={() => change({ pool: [] })}>自动</Button>
          {accounts.map(a => <label key={a.uuid}>
            <input type="checkbox" checked={pool.includes(a.uuid)} onChange={e => change({
              pool: e.target.checked ? [...pool, a.uuid] : pool.filter(id => id !== a.uuid),
            })} />{a.alias || a.uuid}
          </label>)}
        </div>
        <div className="st-bar">
          {batch && <span className="st-muted">导入默认值</span>}
          <KindSelect value={kind} change={kind => change({ kind })} />
          <select aria-label="重复次数" value={repeat} onChange={e => change({ repeat: e.target.value })}>
            {[1, 2, 3, 4].map(n => <option key={n} value={n}>生成 {n} 次</option>)}
          </select>
          <input hidden multiple type="file" ref={files} accept={imageTypes.join(",")} onChange={e => {
            const list = Array.from(e.target.files ?? []); e.target.value = ""; run(() => addFiles(list));
          }} />
          <Button disabled={uploading} onClick={() => files.current?.click()}><ImagePlus />{uploading ? "正在归档…" : "上传参考图"}</Button>
          <small>支持拖放或粘贴，最多 6 张。大尺寸 PNG、JPEG 会缩小上传副本，原件保留在素材库。</small>
        </div>
        {batch ? <>
          <div className="st-card st-stack">
            <textarea aria-label="批量提示词" value={raw} onChange={e => change({ raw: e.target.value })}
              placeholder="每行一条提示词，或粘贴以 prompt 开头的 CSV" />
            <div className="st-bar">
              <input hidden type="file" accept=".csv,.txt" ref={batchFile} onChange={e => {
                const file = e.target.files?.[0]; e.target.value = ""; if (file) run(() => addFiles([file]));
              }} />
              <Button disabled={uploading} onClick={() => batchFile.current?.click()}><FileUp />导入 TXT / CSV</Button>
              <Button disabled={!raw.trim()} onClick={() => run(() => change({ rows: parseRows(raw, kind, repeat), raw: "" }))}>解析文本</Button>
              <Button onClick={() => change({ rows: [...rows, blankRow((rows.at(-1)?.line ?? 0) + 1, kind, repeat)] })}><Plus />添加一行</Button>
            </div>
            <small>导入或解析将替换下方列表。CSV 列为 prompt,kind,mode,reference,repeat，仅 prompt 必填。参考图填写归档 ID 或唯一文件名。</small>
          </div>
          <Pages items={rows} render={(r, i) => {
            const result = checked[i];
            return <div className="st-job st-stack" key={r.line}>
              <div className="st-bar">
                <strong>行 {r.line}</strong>
                <KindSelect value={r.kind} change={kind => edit(i, { kind })} />
                <select aria-label="输入模式" value={r.mode} onChange={e => edit(i, { mode: e.target.value, reference: e.target.value === "text" ? "" : r.reference })}>
                  {!["text", "reference"].includes(r.mode) && <option disabled value={r.mode}>{r.mode}</option>}
                  <option value="text">文字</option><option value="reference">参考图</option>
                </select>
                <ImageSelect images={images} value={typeof result === "string" ? r.reference : result.referenceIds[0] ?? ""}
                  choose={reference => edit(i, { reference, mode: reference ? "reference" : "text" })} />
                <label>次数<input aria-label={"第 " + r.line + " 行次数"} value={r.repeat} inputMode="numeric" onChange={e => edit(i, { repeat: e.target.value })} /></label>
                <Button variant="icon" aria-label={"删除第 " + r.line + " 行"} onClick={() => change({ rows: rows.filter((_, n) => n !== i) })}><Trash2 /></Button>
              </div>
              <textarea rows={2} aria-label={"第 " + r.line + " 行提示词"} value={r.prompt} onChange={e => edit(i, { prompt: e.target.value })} />
              {typeof result === "string" && <small role="alert">{result}</small>}
            </div>;
          }} />
        </> : <>
          <textarea className="st-prompt" aria-label="提示词" value={prompt} onChange={e => change({ prompt: e.target.value })}
            placeholder={kind === "image" ? "描述画面、构图与风格，或说明如何编辑参考图…" : "描述主体动作、镜头和节奏，可添加图片作为视频参考…"} />
          <div className="st-bar">
            {refs.length < 6 && <ImageSelect value="" images={images.filter(a => !refs.includes(a.id))} choose={addReference} />}
            <small>{prompt.trim().length} / 4000 · {refs.length ? "参考图" : "文字"}生成{kind === "image" ? "图片" : "视频"}</small>
          </div>
          {refs.map(id => <div className="st-bar" key={id}>
            {thumbs[id] && <img width="100" height="76" style={{ objectFit: "contain" }} src={thumbs[id]} alt="参考图预览" />}
            <Button onClick={() => open(id)}>{images.find(a => a.id === id)?.name || id} · 打开</Button>
            <Button variant="icon" aria-label="移除参考图" onClick={() => change({ refs: refs.filter(x => x !== id) })}><X /></Button>
          </div>)}
        </>}
        <div className="st-bar st-submit">
          <Button variant="primary" disabled={!!invalid || !queue || uploading} onClick={() => run(() => {
            if (!invalid) start(makeBatch(batch ? inputs : [{ prompt, kind, line: 1, repeat: +repeat, referenceIds: refs }], project, pool));
          })}><Play />加入队列</Button>
          <span>{batch ? rows.length + " 行 · " + total : repeat} 项 · 本机素材库</span>
          {invalid && <small>{invalid}</small>}
        </div>
      </div>}
    </div>
  </main>;
}
