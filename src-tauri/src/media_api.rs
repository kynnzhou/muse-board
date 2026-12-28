//! Caller-scoped adapter for Studio. Transport authentication and scopes live in the bridge.
use crate::{
  asset_library::{self, ArchiveSource},
  protocol_client::DirectUploadAttachment,
  session_manager::SessionManager,
  studio,
  workspace::{self, field},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
  fs,
  io::Write,
  path::{Path, PathBuf},
  sync::Arc,
  time::{Duration, Instant},
};
use tauri::AppHandle;
use uuid::Uuid;

type Out = Result<Value, String>;
const MISSING: &str = "未找到可用的媒体资源";
const MAX: usize = 20 * 1024 * 1024;

fn principal(caller: &str) -> Result<(), String> {
  if caller.trim().is_empty() {
    return Err("缺少调用方".into());
  }
  Ok(())
}
fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
  let value = field(args, key);
  if value.trim().is_empty() {
    return Err(format!("缺少 {key}"));
  }
  Ok(value)
}
fn number(args: &Value, key: &str, default: u64, min: u64, max: u64) -> Result<u64, String> {
  match args.get(key) {
    None => Ok(default),
    Some(v) => v
      .as_u64()
      .filter(|n| (min..=max).contains(n))
      .ok_or_else(|| format!("{key} 应为 {min} 到 {max} 的整数")),
  }
}
fn only(args: &Value, keys: &[&str]) -> Result<(), String> {
  if !args
    .as_object()
    .is_some_and(|m| m.keys().all(|k| keys.contains(&k.as_str())))
  {
    return Err("不支持的媒体参数".into());
  }
  Ok(())
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
  format!("{:x}", Sha256::digest(bytes))
}
fn decode(data: &str, max: usize) -> Result<Vec<u8>, String> {
  if data.is_empty() || data.len() > max.div_ceil(3) * 4 {
    return Err("附件为空或过大".into());
  }
  let bytes = STANDARD.decode(data).map_err(|_| "无效的 Base64")?;
  if bytes.len() > max {
    return Err("附件过大".into());
  }
  Ok(bytes)
}

fn mime(bytes: &[u8], name: &str) -> Result<(&'static str, &'static str), String> {
  if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
    return Ok(("image/png", "png"));
  }
  if bytes.starts_with(&[255, 216, 255]) {
    return Ok(("image/jpeg", "jpg"));
  }
  if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
    return Ok(("image/webp", "webp"));
  }
  if bytes.get(4..8) == Some(b"ftyp") && bytes.len() > 16 {
    return Ok(("video/mp4", "mp4"));
  }
  if bytes.starts_with(b"%PDF-") {
    return Ok(("application/pdf", "pdf"));
  }
  let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
  if bytes.starts_with(b"PK\x03\x04") {
    match ext.as_str() {
      "docx" => {
        return Ok((
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "docx",
        ))
      }
      "xlsx" => {
        return Ok((
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "xlsx",
        ))
      }
      "pptx" => {
        return Ok((
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          "pptx",
        ))
      }
      _ => return Err("不支持的压缩附件".into()),
    }
  }
  if !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok() {
    return Ok(match ext.as_str() {
      "md" => ("text/markdown", "md"),
      "csv" => ("text/csv", "csv"),
      "json" => ("application/json", "json"),
      _ => ("text/plain", "txt"),
    });
  }
  Err("不支持的附件内容".into())
}
fn filename(raw: &str, ext: &str) -> Result<String, String> {
  if raw.contains(['/', '\\', ':', '?', '#'])
    || raw.contains(char::is_control)
    || raw.starts_with('.')
    || raw.len() > 240
  {
    return Err("附件只接受文件名".into());
  }
  let stem = raw.trim().rsplit_once('.').map_or(raw.trim(), |(s, _)| s);
  Ok(format!(
    "{}.{}",
    if stem.is_empty() { "reference" } else { stem },
    ext
  ))
}

fn asset(root: &Path, id: &str) -> Out {
  let rows = asset_library::handle(root, "asset_list", json!({"includeTrashed":true}))?;
  rows
    .as_array()
    .and_then(|rows| rows.iter().find(|a| a["id"] == id))
    .cloned()
    .ok_or_else(|| MISSING.into())
}
fn path(root: &Path, id: &str) -> Result<PathBuf, String> {
  asset_library::open_path(&root.join("asset_library"), id).map_err(|_| MISSING.into())
}

// A reference grant is persisted with the archive, in the same transaction as its bytes.
// The public archive action cannot mint this source kind. Never use a supplied path or owner.
fn upload(root: &Path, caller: &str, args: &Value) -> Out {
  principal(caller)?;
  only(
    args,
    &[
      "data",
      "data_base64",
      "name",
      "filename",
      "mime",
      "mime_type",
      "mimeType",
    ],
  )?;
  let data = if args.get("data").is_some() {
    required(args, "data")?
  } else {
    required(args, "data_base64")?
  };
  let bytes = decode(data, MAX)?;
  let raw = args
    .get("filename")
    .or_else(|| args.get("name"))
    .and_then(Value::as_str)
    .unwrap_or("");
  let (mime, ext) = mime(&bytes, raw)?;
  let name = filename(raw, ext)?;
  let nonce = Uuid::new_v4().simple().to_string();
  let source = ArchiveSource {
    source_kind: "api_reference".into(),
    source_id: hash(caller),
    source_message_id: nonce.clone(),
    original_name: name,
    mime_type: mime.into(),
    cache_file: format!("{nonce}.{ext}"),
    provider_id: None,
    account_uuid: None,
    task_id: None,
  };
  let staging = root.join(&source.cache_file);
  let mut file = fs::File::create_new(&staging).map_err(|_| "创建上传缓存失败")?;
  let write = file.write_all(&bytes);
  drop(file);
  let result = write
    .map_err(|_| "保存附件失败".to_owned())
    .and_then(|_| asset_library::archive(&root.join("asset_library"), &staging, &source));
  let _ = fs::remove_file(staging);
  let a = result.map_err(|_| "保存参考素材失败")?;
  let kind = if mime.starts_with("image/") {
    "image"
  } else if mime.starts_with("video/") {
    "video"
  } else {
    "document"
  };
  Ok(
    json!({"reference_id":a.id,"filename":a.name,"mime":a.mime_type,"bytes":a.size_bytes,"sha256":a.sha256,"kind":kind}),
  )
}

fn grant(root: &Path, caller: &str, id: &str) -> Result<(Value, PathBuf), String> {
  let a = asset(root, id)?;
  if a["sourceKind"] != "api_reference"
    || a["sourceId"] != hash(caller)
    || !a["trashedAtMs"].is_null()
  {
    return Err(MISSING.into());
  }
  Ok((a, path(root, id)?))
}

/// Resolve REST reference objects or MCP inline files for muse_chat.
pub fn references(
  root: &Path,
  caller: &str,
  args: &Value,
) -> Result<Option<Vec<DirectUploadAttachment>>, String> {
  principal(caller)?;
  if ["local_path", "localPath", "path", "files", "file"]
    .iter()
    .any(|k| args.get(*k).is_some())
  {
    return Err("禁止本地路径".into());
  }
  let Some(items) = args.get("attachments") else {
    return Ok(None);
  };
  let items = items.as_array().ok_or("attachments 应为数组")?;
  if items.len() > 6 {
    return Err("单次最多 6 个附件".into());
  }
  let mut files = Vec::new();
  for item in items {
    let (name, mime_type, bytes) =
      if let Some(id) = item.as_str().or_else(|| item["reference_id"].as_str()) {
        if item.is_object() {
          only(item, &["reference_id"])?;
        }
        let (a, file) = grant(root, caller, id)?;
        if a["sizeBytes"].as_u64().is_none_or(|n| n > MAX as u64) {
          return Err("附件过大".into());
        }
        let bytes = fs::read(file).map_err(|_| MISSING)?;
        (
          field(&a, "name").to_owned(),
          field(&a, "mimeType").to_owned(),
          bytes,
        )
      } else {
        only(item, &["filename", "mime", "data_base64"])?;
        let raw = required(item, "filename")?;
        let bytes = decode(required(item, "data_base64")?, MAX)?;
        let (mime, ext) = mime(&bytes, raw)?;
        (filename(raw, ext)?, mime.into(), bytes)
      };
    files.push(DirectUploadAttachment {
      name,
      mime_type,
      size: bytes.len(),
      data_base64: STANDARD.encode(bytes),
      local_path: None,
      extracted_text: None,
    });
  }
  Ok((!files.is_empty()).then_some(files))
}

fn owned(t: &Value, caller: &str) -> bool {
  !caller.trim().is_empty()
    && t["caller"] == caller
    && t["provider"] == "muse"
    && t["status"] != "removed"
    && matches!(field(t, "kind"), "image" | "video" | "chat")
}
fn task(root: &Path, caller: &str, id: &str) -> Out {
  let t = workspace::get(root, id).map_err(|_| MISSING)?;
  if !owned(&t, caller) {
    return Err(MISSING.into());
  }
  Ok(t)
}
fn jobs(root: &Path, caller: &str) -> Result<Vec<Value>, String> {
  Ok(
    workspace::list(root)?
      .into_iter()
      .filter(|t| owned(t, caller))
      .collect(),
  )
}
fn linked(t: &Value, a: &Value) -> bool {
  t["status"] == "done"
    && a["sourceKind"] == "studio"
    && a["providerId"] == "muse"
    && t["messageId"].is_string()
    && t["accountId"].is_string()
    && a["taskId"] == t["id"]
    && a["sourceId"] == t["id"]
    && a["accountUuid"] == t["accountId"]
    && a["sourceMessageId"] == t["messageId"]
    && t["assetIds"]
      .as_array()
      .is_some_and(|ids| ids.contains(&a["id"]))
}
fn output(root: &Path, caller: &str, id: &str) -> Result<(Value, Value), String> {
  let a = asset(root, id)?;
  let t = workspace::get(root, field(&a, "taskId")).map_err(|_| MISSING)?;
  if !owned(&t, caller)
    && !(t["kind"] == "employee"
      && t["caller"] == caller
      && !caller.is_empty()
      && t["provider"] == "muse")
  {
    return Err(MISSING.into());
  }
  if !linked(&t, &a) {
    return Err(MISSING.into());
  }
  Ok((t, a))
}

/// Only the authenticated HTTP download branch may call this. Never serialize its result to MCP.
pub fn asset_content(root: &Path, caller: &str, args: &Value) -> Out {
  only(args, &["asset_id"])?;
  let id = required(args, "asset_id")?;
  output(root, caller, id)?;
  Ok(json!({"path":path(root,id)?}))
}
fn trash(root: &Path, caller: &str, id: &str) -> Out {
  let (t, a) = output(root, caller, id)?;
  let already = !a["trashedAtMs"].is_null();
  if !already {
    asset_library::handle(root, "asset_trash", json!({"id":id}))?;
  }
  Ok(json!({"asset_id":id,"job_id":t["id"],"trashed":true,"already_trashed":already}))
}

fn status(t: &Value) -> &'static str {
  match field(t, "status") {
    "done" => "succeeded",
    "failed" => "failed",
    "cancelled" => "cancelled",
    "queued" | "submitting" => "queued",
    "submitted" | "running" | "waiting_approval" => "running",
    _ => "needs_review",
  }
}
fn conversation_id(root: &Path, caller: &str, t: &Value) -> Result<String, String> {
  if t["kind"] == "chat" {
    return Ok(
      t["conversationId"]
        .as_str()
        .or(t["conversation_id"].as_str())
        .unwrap_or(field(t, "id"))
        .into(),
    );
  }
  let mut current = t.clone();
  let mut seen = std::collections::HashSet::new();
  while let Some(parent) = current["extendId"].as_str() {
    if !seen.insert(parent.to_owned()) {
      return Err(MISSING.into());
    }
    current = task(root, caller, parent)?;
    if current["kind"] != "video" || current["accountId"] != t["accountId"] {
      return Err(MISSING.into());
    }
  }
  Ok(field(&current, "id").to_owned())
}

// Read movie duration without invoking an external program or loading the video into memory.
pub(crate) fn duration_ms(path: &Path) -> Option<u64> {
  use std::io::{Read, Seek, SeekFrom};
  let mut f = fs::File::open(path).ok()?;
  let len = f.metadata().ok()?.len();
  let mut pos = 0;
  let mut header = [0; 8];
  while pos + 8 <= len {
    f.seek(SeekFrom::Start(pos)).ok()?;
    f.read_exact(&mut header).ok()?;
    let size = u32::from_be_bytes(header[..4].try_into().ok()?) as u64;
    if size < 8 || size > len - pos {
      return None;
    }
    match &header[4..] {
      b"moov" => pos += 8,
      b"mvhd" => {
        let mut data = [0u8; 32];
        f.read_exact(&mut data).ok()?;
        let (scale, duration) = if data[0] == 1 {
          (
            &data[20..24],
            u64::from_be_bytes(data[24..32].try_into().ok()?),
          )
        } else {
          (
            &data[12..16],
            u32::from_be_bytes(data[16..20].try_into().ok()?) as u64,
          )
        };
        return duration
          .checked_mul(1000)?
          .checked_div(u32::from_be_bytes(scale.try_into().ok()?) as u64)
          .filter(|v| *v > 0);
      }
      _ => pos += size,
    }
  }
  None
}

fn job(root: &Path, caller: &str, t: &Value) -> Out {
  if !owned(t, caller) {
    return Err(MISSING.into());
  }
  let conversation = if t["kind"] == "image" {
    None
  } else {
    Some(conversation_id(root, caller, t)?)
  };
  let mut outputs = Vec::new();
  for id in t["assetIds"]
    .as_array()
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
  {
    let Ok(a) = asset(root, id) else { continue };
    if !linked(t, &a) {
      continue;
    }
    let file = asset_library::metadata_path(&root.join("asset_library"), id).ok();
    let duration = if t["kind"] == "video" {
      file.as_deref().and_then(duration_ms)
    } else {
      None
    };
    let url = file.as_ref().map(|_| format!("/v1/assets/{id}/content"));
    outputs.push(json!({"asset_id":id,"kind":t["kind"],"mime":a["mimeType"],"filename":a["name"],
      "available":file.is_some(),"bytes":a["sizeBytes"],"duration_ms":duration,"download_url":url,"conversation_id":conversation}));
  }
  // Explicit projection keeps raw messages, cache paths and the caller identifier out of both transports.
  let state = status(t);
  let version = match field(t, "status") {
    "queued" | "submitting" => 1,
    "submitted" => 2,
    "running" => 3,
    "waiting_approval" => 4,
    "needs_review" => 5,
    _ => 6,
  };
  let error = match state {
    "failed" => json!({"code":"failed","message":"任务失败，请在工作台核对"}),
    "needs_review" if t["downloadPending"].as_array().is_some_and(|a| !a.is_empty()) =>
      json!({"code":"download_pending","message":"原件尚未下载，请在创作台仅重新下载"}),
    "needs_review" => json!({"code":"needs_review","message":"结果待核对，请勿重复发送"}),
    _ => Value::Null,
  };
  let extend = t["extendId"].is_string();
  let mode = if t["referenceIds"]
    .as_array()
    .is_some_and(|ids| !ids.is_empty())
  {
    "reference"
  } else {
    "text"
  };
  let result = if t["kind"] == "chat" {
    json!({"text":field(&t["result"],"content"),"choices":t["choices"].as_array().map(|a|a.iter().filter_map(Value::as_str).collect::<Vec<_>>()),"text_truncated":false})
  } else {
    Value::Null
  };
  Ok(
    json!({"id":t["id"],"site":"muse","kind":t["kind"],"mode":mode,"prompt":t["prompt"],"account":t["accountId"],
    "state":t["status"],"status":state,"error":error,"needs_human":state=="needs_review" || t["status"]=="waiting_approval",
    "version":version,"created_at":t["createdAt"],"conversation_id":conversation,"outputs":outputs,"result":result,
    "operation":if extend{"extend"}else if t["kind"]=="chat"{"chat"}else{"generate"},
    "chain_id":if extend{t["batchId"].clone()}else{Value::Null},"batch_id":t["batchId"]}),
  )
}

async fn poll(
  root: &Path,
  mgr: &Arc<SessionManager>,
  caller: &str,
  id: &str,
  wait: u64,
  after: Option<u64>,
) -> Out {
  let until = Instant::now() + Duration::from_secs(wait);
  loop {
    let t = task(root, caller, id)?;
    let t = if t["studioProtocol"] == true {
      studio::refresh(root, t)?
    } else {
      workspace::refresh(root, &mgr.get_snapshot().await, t)?
    };
    let view = job(root, caller, &t)?;
    if !matches!(field(&view, "status"), "queued" | "running")
      || view["needs_human"] == true
      || after.is_some_and(|n| view["version"].as_u64().is_some_and(|v| v > n))
      || Instant::now() >= until
    {
      return Ok(view);
    }
    tokio::time::sleep(
      Duration::from_millis(500).min(until.saturating_duration_since(Instant::now())),
    )
    .await;
  }
}

fn page(root: &Path, caller: &str, rows: &[Value], args: &Value) -> Out {
  let limit = number(args, "limit", 20, 1, 100)? as usize;
  let start = if let Some(cursor) = args.get("cursor") {
    rows
      .iter()
      .position(|t| owned(t, caller) && t["id"] == *cursor)
      .ok_or("无效的游标")?
      + 1
  } else {
    0
  };
  let filter = field(args, "status");
  if !matches!(
    filter,
    "" | "queued" | "running" | "succeeded" | "failed" | "needs_review" | "cancelled"
  ) {
    return Err("未知作业状态".into());
  }
  let mut items: Vec<Value> = Vec::new();
  let mut next = Value::Null;
  for t in &rows[start..] {
    if !owned(t, caller) || (!filter.is_empty() && filter != status(t)) {
      continue;
    }
    if items.len() == limit {
      next = items[limit - 1]["id"].clone();
      break;
    }
    items.push(job(root, caller, t)?);
  }
  Ok(json!({"jobs":items,"next_cursor":next}))
}

fn conversation(root: &Path, caller: &str, id: &str) -> Out {
  let mut turns = Vec::new();
  for t in jobs(root, caller)?.into_iter().rev() {
    if t["kind"] != "image" && conversation_id(root, caller, &t)? == id {
      turns.push(job(root, caller, &t)?)
    }
  }
  let head = turns.last().ok_or(MISSING)?;
  let latest = head["outputs"].as_array().and_then(|a| a.last());
  let can = head["kind"] == "video"
    && head["status"] == "succeeded"
    && latest.is_some_and(|v| v["available"] == true);
  let state = match field(head, "status") {
    "queued" | "running" => "busy",
    "needs_review" => "needs_review",
    _ => "ready",
  };
  Ok(
    json!({"conversation_id":id,"site":"muse","status":state,"can_extend":can,"latest_output":latest,"turns":turns}),
  )
}

fn refs(root: &Path, caller: &str, args: &Value) -> Result<Vec<String>, String> {
  let fields = [
    "reference_ids",
    "reference_id",
    "reference_asset_id",
    "reference_image_base64",
  ];
  if fields.iter().filter(|k| args.get(**k).is_some()).count() > 1 {
    return Err("只能选择一种参考素材来源".into());
  }
  if let Some(id) = args.get("reference_asset_id") {
    let id = id.as_str().ok_or(MISSING)?;
    let (t, _) = output(root, caller, id)?;
    if t["kind"] != "image" {
      return Err("请使用图片素材，视频请使用续接".into());
    }
    path(root, id)?;
    return Ok(vec![id.into()]);
  }
  if let Some(data) = args.get("reference_image_base64") {
    let bytes = decode(data.as_str().ok_or("无效的内联图片")?, 8 * 1024 * 1024)?;
    if !mime(&bytes, "")?.0.starts_with("image/") {
      return Err("仅支持图片参考".into());
    }
    let a = upload(root, caller, &json!({"data":data}))?;
    return Ok(vec![field(&a, "reference_id").into()]);
  }
  let ids = if let Some(ids) = args.get("reference_ids") {
    ids
      .as_array()
      .filter(|a| (1..=6).contains(&a.len()))
      .ok_or("Studio 单次限 1 至 6 张参考图")?
      .clone()
  } else {
    args.get("reference_id").cloned().into_iter().collect()
  };
  ids
    .iter()
    .map(|id| {
      let id = id.as_str().ok_or(MISSING)?;
      if !field(&grant(root, caller, id)?.0, "mimeType").starts_with("image/") {
        return Err("Studio 只支持参考图".into());
      }
      Ok(id.to_owned())
    })
    .collect()
}

// Studio owns each individual task. This small index only records the operation that groups
// them, so an HTTP retry after a changed conversation cannot silently create a new chain.
const DB_ERROR: &str = "操作媒体请求记录失败";
pub(crate) fn instance() -> &'static str {
  static RUN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
  RUN.get_or_init(|| Uuid::new_v4().to_string())
}
fn db(root: &Path) -> Result<rusqlite::Connection, String> {
  let conn = rusqlite::Connection::open(root.join("media-api.sqlite3")).map_err(|_| DB_ERROR)?;
  conn.execute_batch("CREATE TABLE IF NOT EXISTS plans(caller TEXT NOT NULL,id TEXT NOT NULL,signature TEXT NOT NULL,body TEXT NOT NULL,stop TEXT,PRIMARY KEY(caller,id));").map_err(|_|DB_ERROR)?;
  Ok(conn)
}
fn plan(root: &Path, caller: &str, id: &str) -> Result<Option<Value>, String> {
  use rusqlite::OptionalExtension;
  let item = db(root)?
    .query_row(
      "SELECT body,stop FROM plans WHERE caller=?1 AND id=?2",
      [caller, id],
      |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
    )
    .optional()
    .map_err(|_| DB_ERROR)?;
  let Some((body, stop)) = item else {
    return Ok(None);
  };
  let mut data: Value = serde_json::from_str(&body).map_err(|_| DB_ERROR)?;
  data["stop"] = json!(stop);
  Ok(Some(data))
}
fn stop(root: &Path, caller: &str, id: &str, state: &str) -> Result<(), String> {
  db(root)?
    .execute(
      "UPDATE plans SET stop=?3 WHERE caller=?1 AND id=?2 AND stop IS NULL",
      [caller, id, state],
    )
    .map_err(|_| DB_ERROR)?;
  Ok(())
}
fn group(root: &Path, caller: &str, id: &str) -> Result<Vec<Value>, String> {
  Ok(
    jobs(root, caller)?
      .into_iter()
      .rev()
      .filter(|t| t["batchId"] == id)
      .collect(),
  )
}
fn identity(caller: &str, action: &str, args: &Value) -> Result<(String, String), String> {
  let mut body = args.clone();
  let fields = body.as_object_mut().ok_or("无效的请求参数")?;
  fields.remove("wait_seconds");
  let key = match fields.remove("request_id") {
    Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 100 => s,
    None => Uuid::new_v4().to_string(),
    _ => return Err("无效的请求编号".into()),
  };
  let prefix = if action == "muse_generate" {
    "batch"
  } else {
    "chain"
  };
  let digest = hash(json!([caller, action, key]).to_string());
  Ok((format!("{prefix}_{digest}"), hash(body.to_string())))
}
fn steps(args: &Value) -> Result<(u64, u64, String), String> {
  if args.get("times").is_some() && args.get("target_seconds").is_some() {
    return Err("次数与时长只能指定一项".into());
  }
  let target = number(args, "target_seconds", 0, 15, 60)?;
  if target % 5 != 0 {
    return Err("目标时长须为 5 秒的倍数".into());
  }
  let n = number(args, "times", if target == 0 { 1 } else { 6 }, 1, 6)?;
  let directive = field(args, "directive").trim();
  let mode = args.get("mode").map_or(
    if directive.is_empty() {
      "auto"
    } else {
      "directive"
    },
    |v| v.as_str().unwrap_or(""),
  );
  let text = match mode {
    "auto" if directive.is_empty() => {
      "从原视频最后一帧自然续接，保持主体和镜头一致，返回续接后的完整视频。"
    }
    "directive" if !directive.is_empty() && directive.chars().count() <= 1000 => directive,
    _ => return Err("请核对续接模式和指令".into()),
  };
  Ok((n, target, text.to_owned()))
}
fn source(root: &Path, caller: &str, args: &Value) -> Result<(Value, String), String> {
  let id = match (args.get("asset_id"), args.get("conversation_id")) {
    (Some(Value::String(id)), None) => id.clone(),
    (None, Some(Value::String(cid))) => {
      let c = conversation(root, caller, cid)?;
      if c["can_extend"] != true {
        return Err("该会话暂无可续接的视频".into());
      }
      required(&c["latest_output"], "asset_id")?.to_owned()
    }
    _ => return Err("请指定一个素材或会话".into()),
  };
  let (t, _) = output(root, caller, &id)?;
  if t["kind"] != "video" || t["assetIds"].as_array().and_then(|a| a.last()) != Some(&json!(id)) {
    return Err("仅支持最新视频".into());
  }
  path(root, &id)?;
  Ok((t, id))
}

// The lock covers a reservation and the one dispatch it authorizes, never a long poll.
static SUBMIT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
async fn submit(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  p: &Value,
  step: usize,
  previous: &Value,
) -> Out {
  let mut input = p["input"].clone();
  input["requestId"] = json!(format!("{}-{step}", field(p, "id")));
  if p["extend"] == true && step > 1 {
    input["extendId"] = previous["id"].clone();
  }
  studio::handle(app, mgr, caller, "studio_create", input).await
}
fn reached(p: &Value, view: &Value) -> Result<bool, String> {
  let target = p["target"].as_u64().unwrap_or(0);
  if target == 0 {
    return Ok(false);
  }
  let ms = view["outputs"]
    .as_array()
    .and_then(|a| a.last())
    .and_then(|a| a["duration_ms"].as_u64())
    .ok_or("无法确认续接时长")?;
  Ok(ms >= target * 1000)
}
async fn advance(
  app: AppHandle,
  mgr: Arc<SessionManager>,
  caller: String,
  p: Value,
  mut last: Value,
) -> Result<(), String> {
  let root = mgr.app_data_dir().await;
  let id = field(&p, "id");
  for index in 2..=p["count"].as_u64().unwrap_or(1) as usize {
    let deadline = Instant::now() + Duration::from_secs(1800);
    loop {
      tokio::time::sleep(Duration::from_secs(1)).await;
      if Instant::now() >= deadline {
        return Err("续接等待超时".into());
      }
      if !plan(&root, &caller, id)?.ok_or(MISSING)?["stop"].is_null() {
        return Ok(());
      }
      let view = poll(&root, &mgr, &caller, field(&last, "id"), 0, None).await?;
      match field(&view, "status") {
        "running" | "queued" => continue,
        "succeeded" => {
          if reached(&p, &view)? {
            return Ok(());
          }
        }
        _ => return Ok(()),
      }
      break;
    }
    let _guard = SUBMIT.lock().await;
    if !plan(&root, &caller, id)?.ok_or(MISSING)?["stop"].is_null() {
      return Ok(());
    }
    if !crate::agent_access::active(&root, &caller) {
      stop(&root, &caller, id, "cancelled")?;
      return Ok(());
    }
    last = submit(&app, &mgr, &caller, &p, index, &last).await?;
  }
  Ok(())
}

async fn start(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  root: &Path,
  caller: &str,
  action: &str,
  args: &Value,
) -> Result<(Value, bool), String> {
  let extend = action == "muse_extend_video";
  let (id, signature) = identity(caller, action, args)?;
  let _guard = SUBMIT.lock().await;
  if let Some(old) = plan(root, caller, &id)? {
    if old["signature"] != signature {
      return Err("请求编号已用于不同输入".into());
    }
    return Ok((old, true));
  }
  let mut p = json!({"id":id,"signature":signature,"extend":extend,"instance":instance()});
  let input = if extend {
    only(
      args,
      &[
        "asset_id",
        "conversation_id",
        "mode",
        "directive",
        "times",
        "target_seconds",
        "request_id",
        "wait_seconds",
      ],
    )?;
    let (count, target, text) = steps(args)?;
    let (t, asset_id) = source(root, caller, args)?;
    if target > 0 && duration_ms(&path(root, &asset_id)?).is_none_or(|ms| ms >= target * 1000) {
      return Err("请确认原片时长，目标时长须大于原片".into());
    }
    p["count"] = json!(count);
    p["target"] = json!(target);
    p["source"] = json!(asset_id);
    p["conversation"] = json!(conversation_id(root, caller, &t)?);
    p["directive"] = args["directive"].clone();
    json!({"kind":"video","prompt":text,"extendId":t["id"],"accountId":t["accountId"],"batchId":id})
  } else {
    only(
      args,
      &[
        "kind",
        "prompt",
        "account",
        "site",
        "request_id",
        "wait_seconds",
        "repeat",
        "reference_id",
        "reference_ids",
        "reference_asset_id",
        "reference_image_base64",
      ],
    )?;
    if args.get("site").is_some_and(|s| s != "muse")
      || !matches!(field(args, "kind"), "image" | "video")
    {
      return Err("仅支持 Muse 图片或视频".into());
    }
    let prompt = required(args, "prompt")?;
    if prompt.encode_utf16().count() > 4000 {
      return Err("提示词过长".into());
    }
    p["count"] = json!(number(args, "repeat", 1, 1, 4)?);
    let mut uid = String::new();
    if let Some(account) = args.get("account").filter(|a| *a != "auto") {
      let name = account
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("无效账号")?;
      let snap = mgr.get_snapshot().await;
      let mut found = snap.accounts.iter().filter(|a| {
        a.provider_id.is_muse() && (a.uuid == name || a.alias.eq_ignore_ascii_case(name))
      });
      uid = found.next().ok_or("找不到 Muse 账号")?.uuid.clone();
      if found.next().is_some() {
        return Err("账号重名，请使用账号 ID".into());
      }
    }
    let ids = refs(root, caller, args)?;
    json!({"kind":args["kind"],"prompt":prompt,"accountId":uid,"referenceIds":ids,"batchId":id})
  };
  p["input"] = input;
  db(root)?
    .execute(
      "INSERT INTO plans(caller,id,signature,body) VALUES(?1,?2,?3,?4)",
      rusqlite::params![caller, id, signature, p.to_string()],
    )
    .map_err(|_| DB_ERROR)?;
  let first = match submit(app, mgr, caller, &p, 1, &Value::Null).await {
    Ok(t) => t,
    Err(error) => {
      // Never send the same mutation again if dispatch may already have claimed a task.
      if group(root, caller, &id)?.is_empty() {
        db(root)?
          .execute("DELETE FROM plans WHERE caller=?1 AND id=?2", [caller, &id])
          .map_err(|_| DB_ERROR)?;
      }
      return Err(error);
    }
  };
  if p["count"].as_u64().unwrap_or(1) > 1 {
    let (app, mgr, caller, plan) = (app.clone(), mgr.clone(), caller.to_owned(), p.clone());
    tauri::async_runtime::spawn(async move {
      if advance(app, mgr.clone(), caller.clone(), plan, first)
        .await
        .is_err()
      {
        let _ = stop(&mgr.app_data_dir().await, &caller, &id, "needs_review");
      }
    });
  }
  Ok((p, false))
}

fn chain(root: &Path, caller: &str, id: &str) -> Out {
  plan(root, caller, id)?
    .filter(|p| p["extend"] == true)
    .ok_or_else(|| MISSING.into())
}
fn chain_view(p: &Value, views: &[Value]) -> Value {
  let last = views.last().unwrap_or(&Value::Null);
  let done = views.iter().filter(|v| v["status"] == "succeeded").count() as u64;
  let target = p["target"].as_u64().unwrap_or(0);
  let count = p["count"].as_u64().unwrap_or(1);
  // An interrupted worker has no authority to restart itself after a process restart.
  let (state, reason) = match (field(p, "stop"), field(last, "status")) {
    (_, "needs_review") | ("needs_review", _) => ("needs_review", "needs_review"),
    (_, "cancelled") | ("cancelled", _) => ("cancelled", "cancelled"),
    (_, "failed") => ("stopped", "failed"),
    (_, "queued" | "running") => ("running", ""),
    (_, "succeeded") => match reached(p, last) {
      Ok(true) => ("completed", "target_reached"),
      Err(_) => ("needs_review", "duration_unknown"),
      Ok(false) if done >= count && target > 0 => ("stopped", "max_steps"),
      Ok(false) if done >= count => ("completed", "times_reached"),
      _ if p["instance"] != instance() => ("needs_review", "interrupted"),
      _ => ("running", ""),
    },
    _ => ("needs_review", "interrupted"),
  };
  let steps:Vec<_>=views.iter().enumerate().map(|(i,v)|{
    let out=v["outputs"].as_array().and_then(|a|a.last()).unwrap_or(&Value::Null);
    json!({"step":i+1,"job_id":v["id"],"status":v["status"],"state":v["state"],"duration_ms":out["duration_ms"],"output":out})
  }).collect();
  let latest = steps.iter().rev().find_map(|s| s["output"].as_object());
  let request = if target > 0 {
    json!({"target_seconds":target})
  } else {
    json!({"times":count})
  };
  json!({"id":p["id"],"site":"muse","conversation_id":p["conversation"],"status":state,
    "stop_reason":if reason.is_empty(){None}else{Some(reason)},"mode":if p["directive"].is_string(){"directive"}else{"auto"},
    "directive":p["directive"],"plan":request,"max_steps":count,"steps_done":done,
    "account":p["input"]["accountId"],"source_asset_id":p["source"],"latest_output":latest,
    "version":steps.len()*10+last["version"].as_u64().unwrap_or(0) as usize+usize::from(state!="running"),"steps":steps})
}
async fn progress(
  root: &Path,
  mgr: &Arc<SessionManager>,
  caller: &str,
  id: &str,
  wait: u64,
) -> Out {
  let deadline = Instant::now() + Duration::from_secs(wait);
  loop {
    let p = chain(root, caller, id)?;
    let mut rows = group(root, caller, id)?;
    if let Some(t) = rows.last_mut() {
      *t = workspace::refresh(root, &mgr.get_snapshot().await, t.clone())?;
    }
    let views = rows
      .iter()
      .map(|t| job(root, caller, t))
      .collect::<Result<Vec<_>, _>>()?;
    let c = chain_view(&p, &views);
    if c["status"] != "running"
      || views.last().is_some_and(|v| v["needs_human"] == true)
      || Instant::now() >= deadline
    {
      return Ok(json!({"chain":c,"jobs":views}));
    }
    tokio::time::sleep(
      Duration::from_millis(500).min(deadline.saturating_duration_since(Instant::now())),
    )
    .await;
  }
}
async fn cancel(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  t: &Value,
) -> Result<(), String> {
  if !owned(t, caller) {
    return Err(MISSING.into());
  }
  if !matches!(
    field(t, "status"),
    "submitted" | "running" | "waiting_approval"
  ) {
    return Ok(());
  }
  let input = json!({"id":t["id"]});
  if t["kind"] == "chat" {
    workspace::task_action(app, mgr, caller, "task_cancel", input, None).await?;
  } else {
    studio::handle(app, mgr, caller, "studio_cancel", input).await?;
  }
  Ok(())
}

pub async fn handle(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  action: &str,
  args: Value,
) -> Out {
  principal(caller)?;
  let root = &mgr.app_data_dir().await;
  let wait = number(&args, "wait_seconds", 0, 0, 50)?;
  match action {
    "muse_reference" => upload(root, caller, &args),
    // This shared dispatcher cannot distinguish an MCP invocation from HTTP by caller or args.
    "muse_asset_content" => Err("仅允许 REST 下载分支调用 asset_content".into()),
    "muse_delete_output" => {
      only(&args, &["asset_id"])?;
      trash(root, caller, required(&args, "asset_id")?)
    }
    "muse_get_job" => {
      only(&args, &["job_id", "wait_seconds", "after_version"])?;
      let after = args
        .get("after_version")
        .map(|_| number(&args, "after_version", 0, 0, 999_999_999_999_999))
        .transpose()?;
      let view = poll(root, mgr, caller, required(&args, "job_id")?, wait, after).await?;
      Ok(json!({"job":view}))
    }
    "muse_list_jobs" => {
      only(&args, &["limit", "cursor", "status"])?;
      let snap = mgr.get_snapshot().await;
      let rows = jobs(root, caller)?
        .into_iter()
        .map(|t| workspace::refresh(root, &snap, t))
        .collect::<Result<Vec<_>, _>>()?;
      page(root, caller, &rows, &args)
    }
    "muse_conversation" => {
      only(&args, &["conversation_id"])?;
      let id = required(&args, "conversation_id")?;
      let snap = mgr.get_snapshot().await;
      for t in jobs(root, caller)? {
        if t["kind"] != "image" && conversation_id(root, caller, &t)? == id {
          workspace::refresh(root, &snap, t)?;
          break;
        }
      }
      let mut c = conversation(root, caller, id)?;
      if c["can_extend"] == true {
        let head = c["turns"]
          .as_array()
          .and_then(|a| a.last())
          .ok_or(MISSING)?;
        let t = task(root, caller, field(head, "id"))?;
        c["can_extend"] = json!(studio::check_source(root, &t, caller).is_ok());
      }
      Ok(c)
    }
    "muse_generate" | "muse_extend_video" => {
      let (p, replayed) = start(app, mgr, root, caller, action, &args).await?;
      let id = field(&p, "id");
      let mut reply = if p["extend"] == true {
        progress(root, mgr, caller, id, wait).await?
      } else {
        let rows = group(root, caller, id)?;
        let first = rows.first().ok_or("原任务不可用，请人工核对")?;
        if wait > 0 {
          poll(root, mgr, caller, field(first, "id"), wait, None).await?;
        }
        let views = group(root, caller, id)?
          .iter()
          .map(|t| job(root, caller, t))
          .collect::<Result<Vec<_>, _>>()?;
        json!({"jobs":views,"batch_id":id})
      };
      reply["replayed"] = json!(replayed);
      Ok(reply)
    }
    "muse_cancel_job" => {
      only(&args, &["job_id"])?;
      let id = required(&args, "job_id")?;
      let _guard = SUBMIT.lock().await;
      let t = workspace::refresh(root, &mgr.get_snapshot().await, task(root, caller, id)?)?;
      if matches!(
        field(&t, "status"),
        "submitted" | "running" | "waiting_approval"
      ) {
        cancel(app, mgr, caller, &t).await?;
        if let Some(batch) = t["batchId"].as_str() {
          stop(root, caller, batch, "cancelled")?;
        }
      }
      Ok(json!({"job":job(root,caller,&task(root,caller,id)?)?}))
    }
    "muse_get_extend" | "muse_cancel_extend" => {
      let cancelling = action == "muse_cancel_extend";
      if cancelling {
        only(&args, &["chain_id"])?
      } else {
        only(&args, &["chain_id", "wait_seconds"])?
      }
      let id = required(&args, "chain_id")?;
      if cancelling {
        let _guard = SUBMIT.lock().await;
        let current = progress(root, mgr, caller, id, 0).await?;
        if current["chain"]["status"] == "running" {
          // Stop future steps. An accepted turn may still finish and must remain observable.
          stop(root, caller, id, "cancelled")?;
        }
      }
      let state = progress(root, mgr, caller, id, wait).await?;
      Ok(json!({"chain":state["chain"]}))
    }
    _ => Err("未知媒体操作".into()),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn archived(root: &Path, caller: &str) -> (Value, String) {
    let (mut t,_)=workspace::claim(root,caller,&json!({}),json!({"provider":"muse","accountId":"a","messageId":"m","kind":"image","result":{"media":[{"local_path":"private"}]}})).unwrap();
    let id = field(&t, "id").to_owned();
    let fixture = root.join("sample.png");
    fs::write(&fixture, b"sample").unwrap();
    let a = asset_library::archive(
      &root.join("asset_library"),
      &fixture,
      &ArchiveSource {
        original_name: "demo.png".into(),
        mime_type: "image/png".into(),
        cache_file: "sample.png".into(),
        source_kind: "studio".into(),
        source_id: id.clone(),
        source_message_id: "m".into(),
        provider_id: Some("muse".into()),
        account_uuid: Some("a".into()),
        task_id: Some(id),
      },
    )
    .unwrap();
    t["assetIds"] = json!([a.id]);
    t["status"] = json!("done");
    workspace::save(root, &t).unwrap();
    (t, a.id)
  }

  #[test]
  fn persisted_grants_are_bound_to_caller_and_revoked_on_trash() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let payload = json!({"filename":"note.txt","data":"eA=="});
    let a = upload(root, "alpha", &payload).unwrap();
    let b = upload(root, "beta", &payload).unwrap();
    assert_ne!(a["reference_id"], b["reference_id"]);
    let id = field(&a, "reference_id");
    let input = json!({"attachments":[{"reference_id":id}]});
    for who in ["beta", "board", ""] {
      assert!(references(root, who, &input).is_err());
    }
    let files = references(root, "alpha", &input).unwrap().unwrap();
    assert_eq!(files[0].name, "note.txt");
    assert_eq!(files[0].data_base64, "eA==");
    assert!(files[0].local_path.is_none());
    assert!(output(root, "alpha", id).is_err());
    assert!(refs(root, "alpha", &json!({"reference_id":id})).is_err());
    asset_library::handle(root, "asset_trash", json!({"id":id})).unwrap();
    assert!(references(root, "alpha", &input).is_err());
    let other = field(&b, "reference_id");
    assert!(grant(root, "beta", other).is_ok());
    fs::write(path(root, other).unwrap(), b"y").unwrap();
    assert!(grant(root, "beta", other).is_err());
    assert!(references(root, "beta", &json!({"attachments":[other]})).is_err());
  }
  #[test]
  fn path_parameters_are_not_attachments() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    for name in [
      "../file.txt",
      r"C:\private.txt",
      r"\\host\share",
      "file:///secret",
      "/tmp/item",
    ] {
      assert!(upload(root, "a", &json!({"data":"eA==","filename":name})).is_err());
      assert!(references(
        root,
        "a",
        &json!({"attachments":[{"filename":name,"data_base64":"eA=="}]})
      )
      .is_err());
    }
    for input in [
      json!({"local_path":"x"}),
      json!({"attachments":[{"localPath":"x"}]}),
      json!({"attachments":[{"reference_id":"id","path":"x"}]}),
      json!({"attachments":[{"filename":"x","data_base64":"eA==","path":"x"}]}),
    ] {
      assert!(references(root, "a", &input).is_err());
    }
    let files = references(
      root,
      "a",
      &json!({"attachments":[{"filename":"demo.md","data_base64":"eA=="}]}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(files[0].mime_type, "text/markdown");
    assert_eq!(files[0].size, 1);
    assert!(references(root, "a", &json!({})).unwrap().is_none());
  }
  #[test]
  fn outputs_require_matching_task_and_archive_and_cannot_be_grants() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let (mut t, id) = archived(root, "alpha");
    let args = json!({"asset_id":id});
    let input = json!({"reference_asset_id":id});
    t["kind"] = json!("employee");
    workspace::save(root, &t).unwrap();
    assert!(asset_content(root, "alpha", &args).is_ok());
    assert!(asset_content(root, "beta", &args).is_err());
    t["kind"] = json!("image");
    workspace::save(root, &t).unwrap();
    for who in ["board", "beta", ""] {
      assert!(task(root, who, field(&t, "id")).is_err());
      assert!(asset_content(root, who, &args).is_err());
      assert!(trash(root, who, &id).is_err());
      assert!(refs(root, who, &input).is_err());
      assert!(job(root, who, &t).is_err());
    }
    assert!(grant(root, "alpha", &id).is_err());
    assert!(asset_content(root, "alpha", &json!({"asset_id":id,"path":"other"})).is_err());
    let result = asset_content(root, "alpha", &args).unwrap();
    assert_eq!(fs::read(field(&result, "path")).unwrap(), b"sample");
    assert_eq!(refs(root, "alpha", &input).unwrap(), vec![id.clone()]);
    let view = job(root, "alpha", &t).unwrap();
    assert_eq!(
      view["outputs"][0]["download_url"],
      format!("/v1/assets/{id}/content")
    );
    for secret in ["local_path", "private", "alpha", "caller", "media_cache"] {
      assert!(!view.to_string().contains(secret));
    }
    for key in ["messageId", "accountId", "assetIds"] {
      let original = t[key].take();
      workspace::save(root, &t).unwrap();
      assert!(asset_content(root, "alpha", &args).is_err());
      t[key] = original;
    }
    workspace::save(root, &t).unwrap();
    assert_eq!(trash(root, "alpha", &id).unwrap()["already_trashed"], false);
    assert_eq!(trash(root, "alpha", &id).unwrap()["already_trashed"], true);
    assert!(asset_content(root, "alpha", &args).is_err());
    assert!(refs(root, "alpha", &input).is_err());
    let v = job(root, "alpha", &t).unwrap();
    assert_eq!(v["outputs"][0]["available"], false);
    assert!(v["outputs"][0]["download_url"].is_null());
  }
  #[test]
  fn list_and_lineage_cannot_cross_callers() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    for caller in ["a", "b", "a"] {
      workspace::claim(
        root,
        caller,
        &json!({}),
        json!({"kind":"video","accountId":"same","provider":"muse"}),
      )
      .unwrap();
    }
    let rows = workspace::list(root).unwrap();
    let first = page(root, "a", &rows, &json!({"limit":1})).unwrap();
    assert_eq!(first["next_cursor"], rows[0]["id"]);
    let second = page(root, "a", &rows, &json!({"cursor":first["next_cursor"]})).unwrap();
    assert_eq!(second["jobs"][0]["id"], rows[2]["id"]);
    assert!(second["next_cursor"].is_null());
    assert!(page(root, "b", &rows, &json!({"cursor":first["next_cursor"]})).is_err());
    let mut child = rows[0].clone();
    child["extendId"] = rows[1]["id"].clone();
    assert!(conversation_id(root, "a", &child).is_err());
    assert!(conversation(root, "a", field(&rows[1], "id")).is_err());
    assert_eq!(jobs(root, "a").unwrap().len(), 2);
  }
  #[test]
  fn plan_key_ignores_wait_but_not_input_or_principal() {
    let args = json!({"prompt":"a","request_id":"r"});
    let key = identity("a", "muse_generate", &args).unwrap();
    assert_eq!(
      key,
      identity(
        "a",
        "muse_generate",
        &json!({"prompt":"a","request_id":"r","wait_seconds":1})
      )
      .unwrap()
    );
    assert_ne!(key.0, identity("b", "muse_generate", &args).unwrap().0);
    assert_ne!(key.0, identity("a", "muse_extend_video", &args).unwrap().0);
    assert_ne!(
      key.1,
      identity(
        "a",
        "muse_generate",
        &json!({"request_id":"r","prompt":"b"})
      )
      .unwrap()
      .1
    );
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    db(root)
      .unwrap()
      .execute(
        "INSERT INTO plans(caller,id,signature,body) VALUES('a','c','s',?1)",
        [json!({"extend":true}).to_string()],
      )
      .unwrap();
    stop(root, "b", "c", "cancelled").unwrap();
    assert!(chain(root, "b", "c").is_err());
    assert!(chain(root, "a", "c").unwrap()["stop"].is_null());
    stop(root, "a", "c", "cancelled").unwrap();
    assert_eq!(chain(root, "a", "c").unwrap()["stop"], "cancelled");
  }
  #[test]
  fn bounded_chains_stop_on_uncertainty_or_target() {
    for args in [
      json!({"times":7}),
      json!({"times":0}),
      json!({"times":1,"target_seconds":15}),
      json!({"target_seconds":19}),
      json!({"mode":"directive"}),
    ] {
      assert!(steps(&args).is_err());
    }
    let mut p = json!({"instance":instance(),"count":2,"target":15});
    let mut rows = vec![json!({"status":"succeeded","outputs":[{"duration_ms":10000}]})];
    assert_eq!(chain_view(&p, &rows)["status"], "running");
    p["instance"] = json!("old");
    assert_eq!(chain_view(&p, &rows)["status"], "needs_review");
    rows.push(json!({"status":"succeeded","outputs":[{"duration_ms":15000}]}));
    assert_eq!(chain_view(&p, &rows)["status"], "completed");
    rows[1]["outputs"] = json!([]);
    assert_eq!(chain_view(&p, &rows)["status"], "needs_review");
    rows[1]["status"] = json!("needs_review");
    assert_eq!(chain_view(&p, &rows)["status"], "needs_review");
    rows[1]["status"] = json!("cancelled");
    assert_eq!(chain_view(&p, &rows)["status"], "cancelled");
  }
}
