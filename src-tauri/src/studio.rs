use crate::{
  asset_library::{self, ArchiveSource},
  protocol_client::DirectUploadAttachment,
  session_manager::SessionManager,
  storage::{now_ms, AccountRecord, AuthState, CueDirectChatRecord, GroupChatMessage, GroupReplyStatus},
  workspace::{self, field},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
  fs,
  io::{Read, Write},
  path::Path,
  sync::Arc,
};
use uuid::Uuid;

type Out = Result<Value, String>;
const MAX_IMAGE: usize = 20 * 1024 * 1024;

fn image_type(bytes: &[u8]) -> Result<(&'static str, &'static str), String> {
  if bytes.len() >= 30
    && bytes.starts_with(b"RIFF")
    && bytes[8..12] == *b"WEBP"
    && matches!(&bytes[12..16], b"VP8 " | b"VP8L" | b"VP8X")
    && u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize == bytes.len() - 8
  {
    let size = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
    if size <= bytes.len() - 20
      && match &bytes[12..16] {
        b"VP8 " => size >= 10 && bytes[23..26] == [0x9d, 0x01, 0x2a],
        b"VP8L" => size >= 5 && bytes[20] == 0x2f,
        _ => {
          size == 10
            && bytes[30..]
              .windows(4)
              .any(|chunk| matches!(chunk, b"VP8 " | b"VP8L" | b"ANMF"))
        }
      }
    {
      return Ok(("image/webp", "webp"));
    }
    return Err("WebP 文件不完整".into());
  }
  let format = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
    ("image/png", "png")
  } else if bytes.starts_with(&[255, 216, 255]) {
    ("image/jpeg", "jpg")
  } else {
    return Err("仅支持 PNG、JPEG、WebP 图片".into());
  };
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  image::load_from_memory(bytes).map_err(|_| "图片损坏或无法解码")?;
  Ok(format)
}

fn media_name(name: &str, ext: &str) -> String {
  let leaf = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
  let stem = Path::new(leaf).file_stem().and_then(|s| s.to_str()).unwrap_or("");
  let stem: String = stem
    .chars()
    .filter(|c| !c.is_control() && !"?#:".contains(*c))
    .take(200)
    .collect();
  format!("{}.{}", if stem.is_empty() { "studio" } else { &stem }, ext)
}

fn reference(root: &Path, args: &Value) -> Out {
  let data = field(args, "data");
  if data.len() > MAX_IMAGE.div_ceil(3) * 4 {
    return Err("参考图超过 20 MiB".into());
  }
  let bytes = STANDARD.decode(data).map_err(|_| "无效的参考图 Base64")?;
  if bytes.len() > MAX_IMAGE {
    return Err("参考图超过 20 MiB".into());
  }
  let (mime, ext) = image_type(&bytes)?;
  if field(args, "mimeType") != mime || field(args, "name").trim().is_empty() {
    return Err("请核对参考图名称和文件类型".into());
  }
  let id = Uuid::new_v4().simple().to_string();
  let source = ArchiveSource {
    original_name: media_name(field(args, "name"), ext),
    mime_type: mime.into(),
    provider_id: None,
    account_uuid: None,
    source_kind: "studio_reference".into(),
    source_id: id.clone(),
    source_message_id: id.clone(),
    cache_file: format!("{id}.{ext}"),
    task_id: None,
  };
  // The supplied filename is metadata only. Never stage bytes at a user-supplied path.
  let path = root.join(&source.cache_file);
  let mut file = fs::File::create_new(&path).map_err(|e| e.to_string())?;
  let written = file.write_all(&bytes);
  drop(file);
  let result = written
    .map_err(|e| e.to_string())
    .and_then(|_| asset_library::archive(&root.join("asset_library"), &path, &source));
  let _ = fs::remove_file(path);
  Ok(json!(result?))
}

fn attachments(library: &Path, ids: &[String]) -> Result<Vec<DirectUploadAttachment>, String> {
  let mut files = Vec::new();
  for id in ids {
    let path = asset_library::open_path(library, id)?;
    let bytes = read_image(&path)?;
    let (mime, ext) = image_type(&bytes)?;
    files.push(DirectUploadAttachment {
      name: format!("reference-{}.{ext}", files.len() + 1),
      mime_type: mime.into(),
      size: bytes.len(),
      data_base64: STANDARD.encode(bytes),
      local_path: None,
      extracted_text: None,
    });
  }
  Ok(files)
}

fn read_image(path: &Path) -> Result<Vec<u8>, String> {
  let f = fs::File::open(path).map_err(|e| e.to_string())?;
  let mut bytes = Vec::new();
  f.take(MAX_IMAGE as u64 + 1)
    .read_to_end(&mut bytes)
    .map_err(|e| e.to_string())?;
  if bytes.len() > MAX_IMAGE {
    return Err("参考图超过 20 MiB".into());
  }
  Ok(bytes)
}

fn busy(message: &GroupChatMessage) -> bool {
  message.role == "assistant"
    && matches!(
      message.status,
      GroupReplyStatus::Queued
        | GroupReplyStatus::Sending
        | GroupReplyStatus::Streaming
        | GroupReplyStatus::WaitingApproval
    )
}

pub fn account(
  accounts: &[AccountRecord],
  chats: &[CueDirectChatRecord],
  requested: &str,
  video: bool,
) -> Result<String, String> {
  let now = now_ms();
  for a in accounts {
    if !a.provider_id.is_muse()
      || (!requested.is_empty() && requested != a.uuid)
      || a.auth_state != AuthState::Authenticated
    {
      continue;
    }
    if video && a.video_quota_cooldown_until_ms.is_some_and(|end| end > now) {
      if !requested.is_empty() {
        return Err("原账号视频额度冷却中".into());
      }
      continue;
    }
    if chats.iter().any(|c| {
      c.account_uuid == a.uuid
        && c.provider_id.as_ref().is_some_and(|p| p.is_muse())
        && c.messages.iter().any(busy)
    }) {
      if !requested.is_empty() {
        return Err("指定账号繁忙，请稍后再试".into());
      }
      continue;
    }
    return Ok(a.uuid.clone());
  }
  Err(
    if requested.is_empty() {
      "没有空闲的已登录 Muse 账号"
    } else {
      "指定 Muse 账号不可用或未登录"
    }
    .into(),
  )
}

fn owned(t: &Value, caller: &str) -> bool {
  t["caller"] == caller && t["provider"] == "muse" && matches!(field(t, "kind"), "image" | "video")
}

fn extension_source<'a>(source: &'a Value, caller: &str, requested: &str) -> Result<&'a str, String> {
  let uid = field(source, "accountId");
  if !owned(source, caller)
    || source["kind"] != "video"
    || source["status"] != "done"
    || uid.is_empty()
    || (!requested.is_empty() && requested != uid)
    || !source["assetIds"].as_array().is_some_and(|a| !a.is_empty())
  {
    return Err("仅可使用原账号续接本人已归档的视频任务".into());
  }
  Ok(uid)
}

fn check_topic(source: &Value, context: &[String; 3]) -> Result<(), String> {
  // The implicit first topic can have an empty topic id. The live thread and last reply must still exist.
  if source["topicId"] != context[0]
    || crate::protocol_muse::parse_muse_session_id_from_thread_url(&context[1]).is_none()
    || context[2].is_empty()
    || source["messageId"] != context[2]
  {
    return Err("续接需要原话题的最新视频，请核对当前会话".into());
  }
  Ok(())
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
  account_id: String,
  kind: String,
  prompt: String,
  request_id: String,
  #[serde(default)]
  reference_ids: Vec<String>,
  extend_id: Option<String>,
  batch_id: Option<String>,
  project: Option<String>,
}

impl Create {
  fn parse(args: Value) -> Result<Self, String> {
    let mut input: Self = serde_json::from_value(args).map_err(|_| "无效的 Studio 参数")?;
    input.request_id = input.request_id.trim().to_owned();
    input.prompt = input.prompt.trim().to_owned();
    if input.request_id.is_empty() || input.request_id.len() > 160 {
      return Err("无效的请求编号".into());
    }
    if !matches!(input.kind.as_str(), "image" | "video")
      || input.prompt.is_empty()
      || input.prompt.encode_utf16().count() > 4000
    {
      return Err("请选择图片或视频并填写 1 至 4000 字的提示词".into());
    }
    if input.reference_ids.len() > 6 {
      return Err("单次最多 6 张参考图".into());
    }
    if input.extend_id.is_some() && (input.kind != "video" || !input.reference_ids.is_empty()) {
      return Err("视频续接不能附加参考图".into());
    }
    Ok(input)
  }
  fn instruction(&self) -> String {
    let action = match (&self.extend_id, self.kind.as_str()) {
      (Some(_), _) => "请续接本话题最新的视频，保留原片并返回续接后的视频文件。",
      (_, "image") => "请生成图片并返回图片文件。",
      _ => "请生成视频并返回视频文件。",
    };
    format!("{action}\n{}", self.prompt)
  }
}

fn replay(root: &Path, caller: &str, input: &Value) -> Result<Option<Value>, String> {
  // A retry after a lost response can arrive while the account is busy or the topic has advanced.
  // dispatch still performs the atomic claim for simultaneous first requests.
  let Some(old) = workspace::list(root)?
    .into_iter()
    .find(|t| owned(t, caller) && t["requestId"] == input["requestId"])
  else {
    return Ok(None);
  };
  if old["requestedAccountId"] != input["accountId"]
    || ["kind", "prompt", "referenceIds", "extendId", "batchId", "project"]
      .iter()
      .any(|k| old[*k] != input[*k])
  {
    return Err("请求编号已用于不同任务".into());
  }
  Ok(Some(old))
}

async fn create(
  app: &tauri::AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  root: &Path,
  args: Value,
) -> Out {
  let input = Create::parse(args)?;
  let mut info = json!(input);
  if let Some(old) = replay(root, caller, &info)? {
    return Ok(old);
  }
  let mut send = info.clone();
  send["prompt"] = json!(input.instruction());
  let source = input
    .extend_id
    .as_ref()
    .map(|id| workspace::get(root, id))
    .transpose()?;
  let snap = mgr.get_snapshot().await;
  let requested = match &source {
    Some(t) => extension_source(t, caller, &input.account_id)?,
    None => input.account_id.as_str(),
  };
  let uid = account(
    &snap.accounts,
    &snap.cue_direct_chats,
    requested,
    input.kind == "video",
  )?;
  let ctx = workspace::context(&snap, &uid);
  drop(snap);
  let library = root.join("asset_library");
  if let Some(t) = source {
    check_topic(&t, &ctx)?;
    let asset = t["assetIds"]
      .as_array()
      .and_then(|ids| ids.last())
      .and_then(Value::as_str)
      .ok_or("缺少源视频")?;
    asset_library::open_path(&library, asset)?;
  }
  let files = if input.reference_ids.is_empty() {
    None
  } else {
    Some(
      tauri::async_runtime::spawn_blocking(move || attachments(&library, &input.reference_ids))
        .await
        .map_err(|e| e.to_string())??,
    )
  };
  info["requestedAccountId"] = json!(input.account_id);
  info["accountId"] = json!(uid);
  let (task, _) = workspace::dispatch(app, mgr, caller, &send, info, Some(ctx), files).await?;
  Ok(task)
}

async fn cancel(
  app: &tauri::AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  root: &Path,
  id: &str,
) -> Out {
  let mut task = workspace::get(root, id)?;
  if !owned(&task, caller) {
    return Err("未找到当前调用方的 Studio 任务".into());
  }
  if task["status"] == "cancelled" {
    return Ok(json!(true));
  }
  let uid = field(&task, "accountId");
  let message = field(&task, "messageId");
  let snap = mgr.get_snapshot().await;
  if !matches!(
    field(&task, "status"),
    "submitted" | "running" | "waiting_approval"
  ) || message.is_empty()
    || !snap.cue_direct_chats.iter().any(|c| {
      c.account_uuid == uid
        && c.provider_id.as_ref().is_some_and(|p| p.is_muse())
        && c.messages.iter().any(|m| m.id == message && busy(m))
    })
  {
    return Err("任务已结束或状态待核对，无法取消".into());
  }
  let after = mgr.cancel_direct_message(app, "muse", uid, message).await?;
  let reply = after
    .cue_direct_chats
    .iter()
    .find(|c| c.account_uuid == uid && c.provider_id.as_ref().is_some_and(|p| p.is_muse()))
    .and_then(|c| c.messages.iter().find(|m| m.id == message))
    .ok_or("取消结果待核对")?;
  // The reply can finish between the initial snapshot and the manager's cancellation lock.
  if busy(reply)
    || reply.media.iter().any(|a| task["kind"] == a.kind)
    || workspace::get(root, id)?["status"] == "done"
  {
    return Err("任务状态已改变，请刷新核对".into());
  }
  task["status"] = json!("cancelled");
  workspace::save(root, &task)?;
  Ok(json!(true))
}

pub async fn handle(
  app: &tauri::AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  action: &str,
  args: Value,
) -> Out {
  let root = mgr.app_data_dir().await;
  match action {
    "studio_reference" => tauri::async_runtime::spawn_blocking(move || reference(&root, &args))
      .await
      .map_err(|e| e.to_string())?,
    "studio_create" => create(app, mgr, caller, &root, args).await,
    "studio_cancel" => cancel(app, mgr, caller, &root, field(&args, "id")).await,
    _ => Err("未知 Studio 操作".into()),
  }
}

fn video_type(path: &Path) -> Result<(&'static str, &'static str), String> {
  use std::io::{Seek, SeekFrom};
  let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
  let len = f.metadata().map_err(|e| e.to_string())?.len();
  let mut header = [0u8; 32];
  f.read_exact(&mut header).map_err(|_| "视频文件不完整")?;
  if header.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
    let mut head = header.to_vec();
    f.take(1024 * 1024)
      .read_to_end(&mut head)
      .map_err(|e| e.to_string())?;
    if head.windows(4).any(|s| s == b"webm")
      && head
        .windows(5)
        .any(|s| matches!(s, b"V_VP8" | b"V_VP9" | b"V_AV1"))
      && head.windows(4).any(|s| s == [0x1f, 0x43, 0xb6, 0x75])
    {
      return Ok(("video/webm", "webm"));
    }
    return Err("缺少 WebM 视频轨道或片段".into());
  }
  if &header[4..8] != b"ftyp" {
    return Err("无法识别视频文件".into());
  }
  // A partially downloaded MP4 can have a valid ftyp header without playable media.
  let (mut offset, mut metadata, mut frames) = (0u64, false, false);
  while offset + 8 <= len {
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    f.read_exact(&mut header[..8]).map_err(|_| "视频文件不完整")?;
    let size = match u32::from_be_bytes(header[..4].try_into().unwrap()) {
      0 => len - offset,
      1 => {
        f.read_exact(&mut header[8..16]).map_err(|_| "视频文件不完整")?;
        u64::from_be_bytes(header[8..16].try_into().unwrap())
      }
      n => n as u64,
    };
    if size < 8 || size > len - offset {
      return Err("视频文件不完整".into());
    }
    if &header[4..8] == b"moov" {
      // An audio-only M4A has the same top-level boxes, but no video handler.
      let mut track = Vec::new();
      (&mut f)
        .take((size - 8).min(1024 * 1024))
        .read_to_end(&mut track)
        .map_err(|e| e.to_string())?;
      metadata |= track
        .windows(16)
        .any(|s| &s[..4] == b"hdlr" && &s[12..] == b"vide");
    }
    frames |= &header[4..8] == b"mdat" && size > 16;
    offset += size;
  }
  if !metadata || !frames || offset != len {
    return Err("未收到完整的视频数据".into());
  }
  Ok(("video/mp4", "mp4"))
}

fn archive_output(root: &Path, t: &Value, item: &crate::storage::GroupMediaAttachment) -> Out {
  let file = item.local_path.as_deref().ok_or("媒体尚未下载到本地")?;
  let stem = file.split('.').next().unwrap_or_default().to_ascii_uppercase();
  if stem.is_empty()
    || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
    || (stem.len() == 4
      && (stem.starts_with("COM") || stem.starts_with("LPT"))
      && stem.as_bytes()[3].is_ascii_digit())
    || file.ends_with('.')
    || file.contains("..")
    || !file
      .bytes()
      .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
  {
    return Err("无效的缓存文件名".into());
  }
  let cache = root.join("media_cache");
  if !fs::symlink_metadata(&cache).is_ok_and(|m| m.is_dir()) {
    return Err("媒体缓存目录不可用".into());
  }
  #[cfg(windows)]
  {
    use std::os::windows::fs::MetadataExt;
    if fs::symlink_metadata(&cache)
      .map_err(|e| e.to_string())?
      .file_attributes()
      & 0x400
      != 0
    {
      return Err("无效的媒体缓存目录".into());
    }
  }
  let path = cache.join(file);
  let meta = fs::symlink_metadata(&path).map_err(|_| "媒体缓存不可用")?;
  if !meta.is_file() || meta.len() == 0 || item.size_bytes.is_some_and(|s| s > 0 && s != meta.len()) {
    return Err("媒体文件为空或不完整".into());
  }
  let (mime, ext) = if item.kind == "video" {
    video_type(&path)?
  } else {
    image_type(&fs::read(&path).map_err(|e| e.to_string())?)?
  };
  let id = field(t, "id");
  let source = ArchiveSource {
    original_name: media_name(item.name.as_deref().unwrap_or(file), ext),
    mime_type: mime.into(),
    provider_id: Some("muse".into()),
    account_uuid: Some(field(t, "accountId").into()),
    source_kind: "studio".into(),
    source_id: id.into(),
    source_message_id: field(t, "messageId").into(),
    cache_file: file.into(),
    task_id: Some(id.into()),
  };
  let library = root.join("asset_library");
  let asset = asset_library::archive(&library, &path, &source)?;
  let archived = asset_library::open_path(&library, &asset.id)?;
  Ok(
    json!({"assetId":asset.id,"kind":item.kind,"name":asset.name,"local_path":archived,"mime_type":asset.mime_type,"size_bytes":asset.size_bytes}),
  )
}

pub fn finish(root: &Path, t: &mut Value, m: &GroupChatMessage) -> Result<(), String> {
  if t["status"] != "done" || !matches!(field(t, "kind"), "image" | "video") {
    return Ok(());
  }
  let mut output = Vec::new();
  let mut reason = "未收到目标类型的本地媒体文件，请核对原会话".to_owned();
  if m.status == GroupReplyStatus::Done
    && m.role == "assistant"
    && t["messageId"] == m.id
    && m
      .sender
      .as_ref()
      .is_none_or(|sender| sender.provider_id.is_muse() && t["accountId"] == sender.uuid)
    && !m.task.as_ref().is_some_and(|a| a.submission_unconfirmed)
  {
    for item in m.media.iter().filter(|a| t["kind"] == a.kind) {
      match archive_output(root, t, item) {
        Ok(value) => {
          if !output.contains(&value) {
            output.push(value)
          }
        }
        Err(error) => reason = error,
      }
    }
  }
  // An archive failure can be retried on refresh, but must never dispatch a second generation.
  if output.is_empty() {
    t["assetIds"] = json!([]);
    t["status"] = json!("needs_review");
    t["result"]["error"] = json!(reason);
  } else {
    t["assetIds"] = Value::Array(output.iter().map(|x| x["assetId"].clone()).collect());
    t["result"]["media"] = Value::Array(output);
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn image_bytes() -> Vec<u8> {
    STANDARD
      .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
      .unwrap()
  }

  fn task() -> Value {
    json!({"id":"t","caller":"local","accountId":"a","provider":"muse","messageId":"m","topicId":"topic","kind":"image","status":"done","result":{"content":"answer"}})
  }

  fn message(kind: &str, file: &str) -> GroupChatMessage {
    serde_json::from_value(json!({"id":"m","role":"assistant","status":"done","media":[{"kind":kind,"url":"","localPath":file,"name":"output"}]})).unwrap()
  }

  #[test]
  fn reference_is_archived_before_upload_and_accepts_only_image_ids() {
    let dir = tempfile::tempdir().unwrap();
    let args = json!({"name":"../ref.png","mimeType":"image/png","data":STANDARD.encode(image_bytes())});
    let asset = reference(dir.path(), &args).unwrap();
    assert_eq!(asset["name"], "ref.png");
    let library = dir.path().join("asset_library");
    let files = attachments(&library, &[field(&asset, "id").into()]).unwrap();
    assert_eq!(files[0].data_base64, args["data"]);
    assert_eq!(files[0].mime_type, "image/png");
    assert!(files[0].local_path.is_none());
    assert!(attachments(&library, &["../ref.png".into()]).is_err());
    let mut bad = args;
    bad["mimeType"] = json!("image/jpeg");
    assert!(reference(dir.path(), &bad).is_err());
    bad["data"] = json!("aGVsbG8=");
    assert!(reference(dir.path(), &bad).is_err());
  }

  #[test]
  fn only_a_verified_matching_output_can_finish_and_survives_cache_eviction() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("media_cache");
    fs::create_dir(&cache).unwrap();
    fs::write(cache.join("a.png"), image_bytes()).unwrap();
    let mut m = message("image", "a.png");
    m.media.push(m.media[0].clone());
    let mut t = task();
    finish(root, &mut t, &m).unwrap();
    assert_eq!(t["status"], "done", "{t}");
    assert_eq!(t["assetIds"].as_array().unwrap().len(), 1);
    let mut replay = task();
    finish(root, &mut replay, &m).unwrap();
    assert_eq!(replay, t);
    let rows = asset_library::handle(root, "asset_list", json!({})).unwrap();
    assert_eq!(rows[0]["id"], t["assetIds"][0]);
    assert_eq!(rows[0]["taskId"], "t");
    assert_eq!(rows[0]["accountUuid"], "a");
    assert_eq!(rows[0]["sourceMessageId"], "m");
    fs::remove_file(cache.join("a.png")).unwrap();
    let path = field(&t["result"]["media"][0], "local_path");
    assert_eq!(fs::read(path).unwrap(), image_bytes());
  }

  #[test]
  fn missing_wrong_or_corrupt_media_never_reports_success() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("media_cache");
    fs::create_dir(&cache).unwrap();
    fs::write(root.join("outside.png"), image_bytes()).unwrap();
    fs::write(cache.join("bad.png"), b"not a picture").unwrap();
    fs::write(cache.join("ok.png"), image_bytes()).unwrap();
    for m in [
      message("video", "ok.png"),
      message("image", "bad.png"),
      message("image", "missing.png"),
      message("image", "../outside.png"),
    ] {
      let mut t = task();
      finish(root, &mut t, &m).unwrap();
      assert_eq!(t["status"], "needs_review");
      assert!(t["result"]["error"].is_string());
      assert_eq!(t["assetIds"], json!([]));
    }
    for status in [
      "running",
      "waiting_approval",
      "cancelled",
      "failed",
      "needs_review",
    ] {
      let mut t = task();
      t["status"] = json!(status);
      finish(root, &mut t, &message("image", "ok.png")).unwrap();
      assert_eq!(t["status"], status);
    }
    assert!(!root.join("asset_library").exists());
  }

  #[test]
  fn archive_error_is_recoverable_without_sending_again() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("media_cache")).unwrap();
    fs::write(root.join("media_cache/a.png"), image_bytes()).unwrap();
    fs::write(root.join("asset_library"), b"unavailable").unwrap();
    let m = message("image", "a.png");
    let mut t = task();
    finish(root, &mut t, &m).unwrap();
    assert_eq!(t["status"], "needs_review");
    fs::remove_file(root.join("asset_library")).unwrap();
    t["status"] = json!("done");
    t["result"] = json!({"content":"answer"});
    finish(root, &mut t, &m).unwrap();
    assert_eq!(t["status"], "done");
    assert_eq!(t["assetIds"].as_array().unwrap().len(), 1);
  }

  #[test]
  fn video_needs_a_complete_container_and_a_video_track() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("media_cache")).unwrap();
    let path = root.join("media_cache/clip.mp4");
    let webm = root.join("media_cache/clip.webm");
    fs::write(
      &webm,
      b"\x1a\x45\xdf\xa3webm00000000V_VP9\x1f\x43\xb6\x750123456789",
    )
    .unwrap();
    assert_eq!(video_type(&webm).unwrap().1, "webm");
    let m = message("video", "clip.mp4");
    let mut t = task();
    t["kind"] = json!("video");
    let mut blob =
      b"\0\0\0\x10ftypisom0000\0\0\0\x18moovhdlr00000000soun\0\0\0\x18mdat0123456789abcdef".to_vec();
    fs::write(&path, &blob).unwrap();
    assert!(video_type(&path).is_err());
    blob[36..40].copy_from_slice(b"vide");
    fs::write(&path, &blob[..blob.len() - 1]).unwrap();
    assert!(video_type(&path).is_err());
    fs::write(&path, &blob).unwrap();
    finish(root, &mut t, &m).unwrap();
    assert_eq!(t["status"], "done", "{t}");
    assert_eq!(t["result"]["media"][0]["kind"], "video");
    assert!(extension_source(&t, "local", "a").is_ok());
  }

  #[test]
  fn extension_is_bound_to_caller_account_topic_and_latest_reply() {
    let mut t = task();
    t["kind"] = json!("video");
    assert!(extension_source(&t, "local", "a").is_err());
    t["assetIds"] = json!(["video1"]);
    assert_eq!(extension_source(&t, "local", "").unwrap(), "a");
    assert!(extension_source(&t, "local", "b").is_err());
    assert!(extension_source(&t, "other", "a").is_err());
    for (topic, url, msg, ok) in [
      ("topic", "muse://session/demo", "m", true),
      ("other", "muse://session/demo", "m", false),
      ("topic", "", "m", false),
      ("topic", "muse://session/demo", "newer", false),
    ] {
      assert_eq!(
        check_topic(&t, &[topic.into(), url.into(), msg.into()]).is_ok(),
        ok
      );
    }
    t["status"] = json!("needs_review");
    assert!(extension_source(&t, "local", "a").is_err());
  }

  #[test]
  fn busy_pinned_account_is_not_replaced_and_auto_skips_approval() {
    let accounts: Vec<AccountRecord> = ["a", "b"]
      .iter()
      .map(|id| {
        serde_json::from_value(
          json!({"providerId":"muse","uuid":id,"alias":id,"createdAtMs":1,"authState":"authenticated"}),
        )
        .unwrap()
      })
      .collect();
    let chat: CueDirectChatRecord = serde_json::from_value(json!({
      "providerId":"muse","accountUuid":"a",
      "messages":[{"role":"assistant","id":"m","status":"waiting_approval"}],"archivedTopics":[]
    }))
    .unwrap();
    let chats = [chat];
    assert!(account(&accounts, &chats, "a", false)
      .unwrap_err()
      .contains("繁忙"));
    assert_eq!(account(&accounts, &chats, "", true).unwrap(), "b");
    assert!(account(&accounts[..1], &chats, "", false).is_err());
  }

  #[test]
  fn interrupted_request_is_read_back_without_reassigning_it() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let args = json!({"accountId":"","kind":"video","prompt":"云","requestId":"job1","batchId":"batch","project":"demo"});
    let input = Create::parse(args).unwrap();
    let mut send = json!(input);
    send["prompt"] = json!(input.instruction());
    let mut info = json!(input);
    info["requestedAccountId"] = json!("");
    info["accountId"] = json!("a");
    info["provider"] = json!("muse");
    let (claimed, _) = workspace::claim(root, "local", &send, info).unwrap();
    assert_eq!(claimed["status"], "needs_review");
    assert_eq!(replay(root, "local", &json!(input)).unwrap().unwrap(), claimed);
    assert!(replay(root, "other", &json!(input)).unwrap().is_none());
    let mut changed = json!(input);
    changed["project"] = json!("different");
    assert!(replay(root, "local", &changed).is_err());
    assert_eq!(workspace::list(root).unwrap().len(), 1);
    changed["messageId"] = json!("untrusted");
    assert!(Create::parse(changed).is_err());
  }
}
