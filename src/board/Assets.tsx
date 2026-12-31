import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, Copy, Download, Eye, FolderOpen, RotateCcw, ScanSearch, Star, Trash2 } from "lucide-react";
import { getLanguage, t } from "../i18n";
import { productionMessage, text } from "./productionLanguage";
import { Button } from "./Button";
import { referenceKey } from "./studioQueue";
import "./assets.css";
import { ImageStage } from "./ImageStage";
import { AssetImage } from "./AssetImage";
import { LayoutGrid, List, File, Film } from "lucide-react";

type Asset = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  archivedAtMs: number;
  sourceKind: "direct" | "group" | "studio" | "studio_reference" | "api_reference";
  sourceId: string;
  sourceMessageId: string;
  providerId: string | null;
  accountUuid: string | null;
  taskId: string | null;
  favorite: boolean;
  trashedAtMs: number | null;
  missing?: boolean;
  batchId?: string;
  project?: string;
  extendId?: string;
  referenceIds?: string[];
  prompt?: string;
  employeeName?: string;
  employeeId?: string;
  versionOf?: string;
};

const call = <T,>(action: string, args: Record<string, unknown>) =>
  invoke<T>("board_workspace", { action, args });

function category(asset: Asset) {
  const type = asset.mimeType.split("/")[0];
  return ["image", "video", "audio"].includes(type) ? type : "file";
}

function sourceLabel(asset: Asset) {
  const { sourceKind, sourceId, sourceMessageId, providerId, accountUuid } = asset;
  const account = [providerId, accountUuid?.slice(-8)].filter(Boolean).join(" ");
  if (sourceKind === "studio_reference") return text("Studio 参考图", "Studio reference");
  if (sourceKind === "api_reference") return text("API 参考素材", "API reference");
  if (sourceKind === "studio") return ["Studio", account, asset.employeeName || asset.employeeId, asset.project, asset.batchId?.slice(-8),
    asset.versionOf && text("前一版 ", "Previous ") + asset.versionOf.slice(-8),
    asset.taskId?.slice(-8), asset.extendId && text("续接自 ", "Extended from ") + asset.extendId.slice(-8),
    asset.referenceIds?.length ? text("参考图 ", "References ") + asset.referenceIds.length : ""].filter(Boolean).join(" · ");
  const topic = sourceKind === "group" ? sourceId : sourceId.split(":").slice(2).join(":");
  return [sourceKind === "group" ? t("群聊") : t("单聊"), account, topic.slice(-8),
    t("消息 {0}", sourceMessageId.slice(-8))].filter(Boolean).join(" · ");
}

function localDay(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

const empty = { query: "", type: "", account: "", day: "", batch: "" };

// Keep the chain intact when a filter hides the middle clip. A missing parent is still a shared key.
function videoChains(items: Asset[], visible: Asset[]) {
  const parents = new Map(items.flatMap((a) => a.taskId && a.extendId ? [[a.taskId, a.extendId] as const] : []));
  const groups = new Map<string, Asset[]>();
  for (const asset of visible) {
    let root = asset.taskId;
    const seen = new Set<string>();
    while (root && parents.has(root) && !seen.has(root)) {
      seen.add(root);
      root = parents.get(root) ?? null;
    }
    const key = asset.sourceKind === "studio" && category(asset) === "video" && root
      ? JSON.stringify([asset.accountUuid, root]) : asset.id;
    const clips = groups.get(key);
    if (clips) clips.push(asset);
    else groups.set(key, [asset]);
  }
  return groups;
}

export function Assets({ initialId = "", create }: { initialId?: string; create?: (id:string) => void } = {}) {
  const [grid, setGrid] = useState(!!create);
  const [viewId, inspect] = useState("");
  const [removed, rememberRemoved] = useState<string[]>([]);
  const [picked, choose] = useState<string[]>([]);
  const [items, setItems] = useState<Asset[]>([]);
  const [view, setView] = useState<"all" | "favorites" | "trash">("all");
  const [filters, setFilters] = useState({ ...empty, query: initialId });
  const [revision, refresh] = useState(0);
  const [attempt, retry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ id: string; url: string }>();
  const [expanded, expand] = useState("");
  const [error, setError] = useState("");
  const [notice, report] = useState("");
  const trash = view === "trash";
  const disabled = busy || loading;
  useEffect(() => {
    let active = true;
    setLoading(true); choose([]);
    setError("");
    setPreview(undefined);
    call<Asset[]>(revision ? "asset_rescan" : "asset_list", { trashed: trash, details: true })
      .then((rows) => { if (active) { setItems(rows); setLoadFailed(false); } })
      .catch(() => { if (active) { setItems([]); setLoadFailed(true); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision, trash, attempt]);

  async function run(action: string, asset?: Asset) {
    if (disabled) return;
    if (create && asset && action === "asset_preview" && category(asset) === "image") {
      inspect(asset.id);
      return;
    }
    setBusy(true);
    setError("");
    report("");
    try {
      if (!asset) return await call<void>(action, {});
      const { id } = asset;
      if (action === "reference") {
        const refs: string[] = JSON.parse(sessionStorage.getItem(referenceKey) ?? "[]");
        if (!refs.includes(id)) refs.push(id);
        if (refs.length > 6) throw Error("limit");
        sessionStorage.setItem(referenceKey, JSON.stringify(refs));
        report(`已选 ${refs.length} 张参考图。打开创作台核对草稿后再提交。`);
      } else if (action === "copy") {
        await navigator.clipboard.writeText(id);
        report("已复制素材 ID，可粘贴到 Studio 批量参考图列。");
      } else if (action === "asset_preview") {
        setPreview(preview?.id === id ? undefined : { id, url: await call<string>(action, { id }) });
      } else if (action === "asset_favorite") {
        await call(action, { id, value: !asset.favorite });
        setItems((rows) => rows.map((a) => a.id === id ? { ...a, favorite: !a.favorite } : a));
      } else {
        await call(action, { id });
        if (action === "asset_trash" || action === "asset_restore") {
          choose(ids => ids.filter(i=>i!==id));
          setItems((rows) => rows.filter((a) => a.id !== id));
          setPreview(undefined);
          if (action === "asset_trash") {
            rememberRemoved([id]);
            const refs: string[] = JSON.parse(sessionStorage.getItem(referenceKey) ?? "[]");
            if (refs.includes(id)) {
              const remaining = refs.filter(ref => ref !== id);
              if (remaining.length) sessionStorage.setItem(referenceKey, JSON.stringify(remaining));
              else sessionStorage.removeItem(referenceKey);
            }
          }
          report(trash ? "已恢复素材。" : "已移入回收站，可随时恢复。");
        } else if (action === "asset_export") report("已导出独立副本。");
      }
    } catch (reason) {
      setError(reason instanceof Error && reason.message === "limit" ? "单次最多 6 张参考图"
        : (reason instanceof Error ? reason.message : reason) === "不支持直接打开此文件类型" ? "不支持直接打开此文件类型"
        : action === "asset_preview" ? "无法预览，请打开原件查看。"
        : action === "asset_open" ? "无法打开原件，请检查文件或从会话重新归档。"
        : "操作失败，请检查文件或权限后重试。");
    } finally {
      setBusy(false);
    }
  }

  const { query, type, account, day, batch } = filters;
  const term = query.trim().toLowerCase();
  const accounts = new Set(items.flatMap((a) => a.accountUuid ? [a.accountUuid] : []));
  const batches = new Map(items.flatMap((a) => a.batchId ? [[a.batchId, a.project] as const] : []));
  const visible = items.filter((a) => (view !== "favorites" || a.favorite)
    && (!type || category(a) === type) && (!account || a.accountUuid === account)
    && (!day || localDay(a.archivedAtMs) === day) && (!batch || a.batchId === batch)
    && (!term || [a.name, a.id, a.sourceId, a.sourceMessageId, a.accountUuid, a.mimeType, a.taskId, a.batchId,
      a.project, a.prompt, a.employeeId, a.versionOf, a.extendId, a.referenceIds, sourceLabel(a)].join(" ").toLowerCase().includes(term)));
  const groups = videoChains(items, visible);
  // Keep whole video chains on the same page. Selection and search span the library.
  const pageSize = 96;
  const [requestedPage, setPage] = useState(0);
  const pages = Math.ceil(groups.size / pageSize);
  const page = Math.max(0, Math.min(requestedPage, pages - 1));
  useEffect(() => { setPage(0); }, [filters, view]);
  const selected = new Set(picked);
  const selection = visible.filter(a => selected.has(a.id));
  async function bulk(action: "asset_trash" | "asset_restore" | "asset_export") {
    if (disabled || !selection.length) return;
    setBusy(true); setError("");
    const done = new Set<string>();
    try {
      for (const {id} of selection) {
        try { await call(action, {id}); done.add(id); } catch { /* Keep failures selected for retry. */ }
        report(text("已处理", "Processed") + " " + done.size + " / " + selection.length);
      }
      if (action !== "asset_export") {
        setItems(rows=>rows.filter(a=>!done.has(a.id)));
        setPreview(undefined);
        if (action === "asset_trash") {
          if (done.size) rememberRemoved([...done]);
          const refs: string[] = JSON.parse(sessionStorage.getItem(referenceKey) || "[]");
          sessionStorage.setItem(referenceKey, JSON.stringify(refs.filter(id=>!done.has(id))));
        }
      }
      choose(ids=>ids.filter(id=>!done.has(id)));
      if (done.size !== selection.length) setError(text("部分操作失败，请检查选中的素材。", "Some operations failed. Check the selected assets."));
    } catch { setError(text("请检查本机参考图记录。", "Check local reference data.")); }
    finally { setBusy(false); }
  }
  async function undo() {
    if (disabled || !removed.length) return;
    setBusy(true);
    const failed: string[] = [];
    for (const id of removed) {
      try { await call("asset_restore", {id}); } catch { failed.push(id); }
    }
    rememberRemoved(failed);
    report(failed.length ? text("部分素材未恢复，可重试。", "Some assets could not be restored. Try again.") : "已恢复素材。");
    setBusy(false);
    refresh(n => n+1);
  }
  const pictures = viewId ? visible.filter(a => !a.missing && /^image\/(png|jpeg|webp|gif)$/.test(a.mimeType) && a.sizeBytes <= 20*1024*1024) : [];
  const picture = pictures.find(a=>a.id === viewId);
  const labels = { all: text("全部", "All"), favorites: text("收藏", "Favorites"), trash: text("回收站", "Trash") };
  return (
    <main className="mb-main mb-assets">
      {picture && <ImageStage current={picture} items={pictures} select={inspect} close={()=>inspect("")}/>}
      <div className="mb-heading">
        <h1>{text("素材库", "Asset library")}</h1>
        <div className="mb-asset-actions">
          {create && <>
            <Button variant="icon" aria-label={text("网格视图","Grid view")} aria-pressed={grid} onClick={()=>setGrid(true)}><LayoutGrid/></Button>
            <Button variant="icon" aria-label={text("列表视图","List view")} aria-pressed={!grid} onClick={()=>setGrid(false)}><List/></Button>
          </>}
          <Button disabled={disabled} onClick={() => void run("asset_reveal_export")}><FolderOpen size={15} />{text("导出目录", "Exports")}</Button>
          <Button disabled={disabled} onClick={() => { refresh((n) => n + 1); report(""); }}>
            <ScanSearch size={15} />{text("重新扫描", "Rescan")}
          </Button>
        </div>
      </div>
      <div className="mb-asset-filters">
        {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => (
          <Button key={key} variant={key === view ? "primary" : "outline"} aria-pressed={key === view} disabled={disabled}
            onClick={() => { if ((key === "trash") !== trash) refresh(0); setView(key); rememberRemoved([]); choose([]); setFilters(empty); report(""); setError(""); setPreview(undefined); }}>
            {labels[key]}
          </Button>
        ))}
        <input type="search" aria-label={text("搜索素材", "Search assets")} placeholder={text("提示词、项目、员工、文件名或 ID", "Prompt, project, employee, name or ID")}
          value={query} onChange={(e) => setFilters({ ...filters, query: e.target.value })} />
        <select aria-label={text("类型", "Type")} value={type} onChange={(e) => setFilters({ ...filters, type: e.target.value })}>
          <option value="">{text("全部类型", "All types")}</option>
          <option value="image">{t("图片")}</option><option value="video">{t("视频")}</option>
          <option value="audio">{t("音频")}</option><option value="file">{t("文件")}</option>
        </select>
        <select aria-label={text("账号", "Account")} value={account} onChange={(e) => setFilters({ ...filters, account: e.target.value })}>
          <option value="">{text("全部账号", "All accounts")}</option>
          {[...accounts].map((id) => <option value={id} key={id}>{id.slice(-8)}</option>)}
        </select>
        <select aria-label={text("批次", "Batch")} value={batch} onChange={(e) => setFilters({ ...filters, batch: e.target.value })}>
          <option value="">{text("全部批次", "All batches")}</option>
          {[...batches].map(([id, project]) => <option value={id} key={id}>{project} · {id.slice(-8)}</option>)}
        </select>
        <input type="date" aria-label={text("归档日期", "Archive date")} value={day} onChange={(e) => setFilters({ ...filters, day: e.target.value })} />
        <Button variant="link" onClick={() => setFilters(empty)}>{text("清空筛选", "Clear filters")}</Button>
      </div>
      {loadFailed && !loading ? <p role="alert">{productionMessage("读取归档列表失败")}
        <Button disabled={disabled} onClick={() => retry(n => n + 1)}>{text("重试", "Retry")}</Button></p> :
      <p className={loading && create ? "lake-loading" : undefined} role="status">{loading ? t("加载中…") : productionMessage(notice) || text(visible.length + " 件素材", visible.length === 1 ? "1 asset" : visible.length + " assets") + " · " +
        (trash ? text("回收期间不能作为参考图使用。", "Restore before using as a reference.") : t("原件保存在本机，清理会话缓存后仍可打开。"))}</p>}
      {create && !!removed.length && <div className="mb-asset-filters"><Button disabled={disabled} onClick={undo}><RotateCcw/>{text("撤销移入回收站", "Undo move to trash")} · {removed.length}</Button></div>}
      {!!selection.length && <div className="mb-asset-filters lake-selection"><b>{text("已选", "Selected")} · {selection.length}</b>
        {!trash && <Button disabled={disabled || selection.some(a=>a.missing)} onClick={()=>bulk("asset_export")}>{text("批量导出", "Export selected")}</Button>}
        <Button disabled={disabled} onClick={()=>bulk(trash?"asset_restore":"asset_trash")}>{trash ? text("恢复所选", "Restore selected") : text("移入回收站", "Move to trash")}</Button>
        <Button disabled={disabled} onClick={()=>choose([])}>{text("取消选择","Deselect")}</Button></div>}
      {!loading && pages > 1 && <div className="mb-asset-filters asset-pages">
        <Button disabled={disabled || !page} onClick={()=>setPage(page-1)}>{text("上一页","Previous")}</Button>
        <select aria-label={text("素材页码","Asset page")} disabled={disabled} value={page}
          onChange={e=>setPage(Number(e.target.value))}>
          {Array.from({length:pages}, (_,i)=><option key={i} value={i}>{i+1} / {pages}</option>)}
        </select>
        <Button disabled={disabled || page+1>=pages} onClick={()=>setPage(page+1)}>{text("下一页","Next")}</Button>
      </div>}
      {error && <p role="alert">{productionMessage(error)}</p>}
      {!loading && !loadFailed && (visible.length ? (
        <ul key={page} className={grid ? "lake-gallery" : ""} aria-label={t("附件归档")}>
          {[...groups].slice(page*pageSize, (page+1)*pageSize).map(([key, clips]) => (expanded === key ? clips : clips.slice(0, 1)).map((asset, index) => {
            const { id, missing, favorite } = asset;
            const action = (cmd: string, label: string, icon: React.ReactNode) => (
              <Button variant="icon" aria-label={label} disabled={disabled}
                aria-pressed={cmd === "asset_favorite" ? favorite : undefined} onClick={() => void run(cmd, asset)}>{icon}</Button>
            );
            const canPreview = /^(image\/(png|jpeg|webp|gif)|video\/(mp4|webm)|audio\/(mpeg|wav))$/.test(asset.mimeType)
              && asset.sizeBytes <= 20 * 1024 * 1024;
            return (
              <li key={id}>
                {grid && <button className="lake-cover" title={asset.name} disabled={disabled || !!missing || trash || !canPreview} onClick={()=>run("asset_preview",asset)}>
                  {!missing && !trash && canPreview && category(asset)==="image" ? <AssetImage id={id} name={asset.name}/> : category(asset)==="video" ? <Film/> : <File/>}
                </button>}
                <div className="mb-asset-info">
                  {create && <input type="checkbox" aria-label={text("选择 ","Select ")+asset.name} disabled={disabled} checked={selected.has(id)} onChange={e=>choose(e.target.checked ? [...picked,id] : picked.filter(i=>i!==id))}/>}
                  <strong dir="auto" title={asset.name}>{asset.name}</strong>
                  {index === 0 && clips.length > 1 && (
                    <Button variant="link" aria-expanded={expanded === key} onClick={() => expand(expanded === key ? "" : key)}>
                      {expanded === key ? text("收起续接链", "Collapse chain") : text("查看续接链", "View chain")} · {clips.length}
                    </Button>
                  )}
                  <span title={sourceLabel(asset)}>{sourceLabel(asset)}</span>
                  {asset.prompt && <span title={asset.prompt}>{asset.prompt}</span>}
                  <span>{asset.sizeBytes.toLocaleString(getLanguage())} B · {new Date(asset.archivedAtMs).toLocaleString(getLanguage())} · {id.slice(-8)}</span>
                  {missing && <em>{text("原件缺失或校验失败", "Original missing or checksum mismatch")}</em>}
                </div>
                <div className="mb-asset-actions">
                  {trash ? <Button disabled={disabled} onClick={() => void run("asset_restore", asset)}><RotateCcw size={15} />{text("恢复", "Restore")}</Button> : <>
                    {action("asset_favorite", favorite ? text("取消收藏", "Unfavorite") : text("收藏素材", "Favorite"), <Star fill={favorite ? "currentColor" : "none"} />)}
                    {!missing && <>
                      {canPreview && action("asset_preview", text("预览", "Preview"), <Eye />)}
                      {canPreview && /^image\/(png|jpeg|webp)$/.test(asset.mimeType) &&
                        <Button disabled={disabled} onClick={() => create ? create(id) : void run("reference", asset)}>{text("用作参考", "Use as reference")}</Button>}
                      {create && category(asset)==="video" && asset.taskId && <Button disabled={disabled} onClick={()=>create(id)}>{text("续接视频","Extend video")}</Button>}
                      {action("copy", text("复制素材 ID", "Copy asset ID"), <Copy />)}
                      {action("asset_reveal", text("定位原件", "Reveal original"), <FolderOpen />)}
                      {action("asset_export", text("导出副本", "Export copy"), <Download />)}
                    </>}
                    {action("asset_trash", text("移入回收站", "Move to trash"), <Trash2 />)}
                    {!missing && <Button disabled={disabled} onClick={() => void run("asset_open", asset)}>{t("打开原件")}</Button>}
                  </>}
                </div>
                {preview?.id === id && <div className="mb-asset-preview">
                  {category(asset) === "image" ? <img src={preview.url} alt={asset.name} /> : category(asset) === "video"
                    ? <video controls src={preview.url} /> : <audio controls src={preview.url} />}
                </div>}
              </li>
            );
          }))}
        </ul>
      ) : !error && <div className="mb-assets-empty">
        <Archive size={30} strokeWidth={1.5} />
        {items.length || view !== "all" ? text("当前没有匹配的素材。", "No matching assets.") : t("在单聊或群聊中点击附件旁的「归档」，原件就会显示在这里。")}
      </div>)}
    </main>
  );
}
