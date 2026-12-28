use crate::{
  asset_library::{self, ArchiveSource},
  media_api::{duration_ms, instance},
  protocol_client::DirectUploadAttachment,
  protocol_muse::{self, MuseStudioMediaItem, MuseStudioOutcome, MuseStudioSendParams},
  session_manager::SessionManager,
  storage::{
    now_ms, AccountKey, AccountRecord, AuthState, CueDirectChatRecord, GroupChatMessage,
    GroupReplyStatus,
  },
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
const MAX_VIDEO: usize = 200 * 1024 * 1024;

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
  let stem = Path::new(leaf)
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or("");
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
    let path = asset_library::verified_path(library, id)?;
    let bytes = upload_image(read_image(&path)?)?;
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

// Only resize the upload copy. The archived reference is also the user's original.
fn upload_image(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  if !bytes.starts_with(b"RIFF") {
    let img = image::load_from_memory(&bytes).map_err(|_| "图片损坏或无法解码")?;
    if img.width().max(img.height()) > 4096 || bytes.len() > 10 * 1024 * 1024 {
      let mut out = Vec::new();
      let scaled = img.thumbnail(3072, 3072);
      if img.color().has_alpha() {
        scaled
          .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
          .map_err(|_| "无法缩小透明图片")?;
        if out.len() > MAX_IMAGE {
          return Err("缩小后的透明图片超过 20 MiB".into());
        }
        return Ok(out);
      }
      let rgb = scaled.to_rgb8();
      image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90)
        .encode_image(&rgb)
        .map_err(|_| "无法缩小上传副本")?;
      return Ok(out);
    }
  }
  Ok(bytes)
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
        && c
          .messages
          .iter()
          .chain(c.archived_topics.iter().flat_map(|t| &t.messages))
          .any(busy)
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

fn extension_source<'a>(
  source: &'a Value,
  caller: &str,
  requested: &str,
) -> Result<&'a str, String> {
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
      (Some(_), _) => {
        "以本话题最新视频的最后一帧为起点自然续接。保留原片全部内容，将新片段拼接到末尾，只返回一份完整 MP4。"
      }
      (_, "image") if !self.reference_ids.is_empty() => "按要求编辑随附参考图，返回新的图片文件。",
      (_, "video") if !self.reference_ids.is_empty() => "使用随附的图片作为画面参考，生成并返回视频文件。",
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
    || [
      "kind",
      "prompt",
      "referenceIds",
      "extendId",
      "batchId",
      "project",
    ]
    .iter()
    .any(|k| old[*k] != input[*k])
  {
    return Err("请求编号已用于不同任务".into());
  }
  Ok(Some(old))
}

// Claims, approval decisions and downloads may race a second window or manual review.
// Only advance the exact revision that was inspected before the operation.
fn persist(root: &Path, old: &Value, next: &Value) -> Result<(), String> {
  let db =
    rusqlite::Connection::open(root.join("board-work.sqlite3")).map_err(|e| e.to_string())?;
  let n = db
    .execute(
      "UPDATE work SET body=?1 WHERE id=?2 AND body=?3",
      rusqlite::params![next.to_string(), field(old, "id"), old.to_string()],
    )
    .map_err(|e| e.to_string())?;
  if n != 1 {
    return Err("任务已变化，请重新核对".into());
  }
  Ok(())
}

fn failed(t: &mut Value, stage: &str, reason: &str) {
  t["status"] = json!(if stage == "before_submit" {
    "failed"
  } else {
    "needs_review"
  });
  t["failureStage"] = json!(stage);
  t["result"]["error"] = json!(reason);
}

pub fn refresh(root: &Path, mut t: Value) -> Out {
  if t["studioProtocol"] == true
    && matches!(field(&t, "status"), "running" | "submitted")
    && t["studioRun"] != instance()
  {
    let old = t.clone();
    if t["studioNode"].is_null() {
      failed(&mut t, "before_submit", "提交前应用关闭，可重试");
    } else {
      failed(
        &mut t,
        "submitted",
        "提交后连接中断，请先核对原会话，不会自动重发",
      );
    }
    persist(root, &old, &t)?;
  }
  Ok(t)
}

pub(crate) fn check_source(root: &Path, t: &Value, caller: &str) -> Result<(), String> {
  extension_source(t, caller, "")?;
  if t["studioProtocol"] != true
    || field(t, "topicId").is_empty()
    || field(t, "studioNode").is_empty()
    || t["assetIds"].as_array().is_none_or(|a| a.len() != 1)
  {
    return Err("缺少唯一视频或原 Studio 会话，无法安全续接".into());
  }
  let asset = t["assetIds"][0].as_str().ok_or("缺少源视频")?;
  let path = asset_library::verified_path(&root.join("asset_library"), asset)?;
  video_type(&path)?;
  if duration_ms(&path).is_none() || t["result"]["media"][0]["durationMs"].is_null() {
    return Err("无法确认原片时长，暂不能续接".into());
  }
  if workspace::list(root)?.iter().any(|j| {
    owned(j, caller)
      && j["extendId"] == t["id"]
      && j["failureStage"] != "before_submit"
      && !(j["status"] == "cancelled" && j["studioNode"].is_null())
  }) {
    return Err("原片已有后续任务，请使用最新片段或先核对在途任务".into());
  }
  Ok(())
}

async fn connection(
  app: &tauri::AppHandle,
  mgr: &SessionManager,
  key: &AccountKey,
) -> Result<(Option<url::Url>, String), String> {
  let proxy = {
    let locked = mgr.inner.lock().await;
    let a = locked
      .store
      .accounts
      .iter()
      .find(|a| {
        a.provider_id == key.provider_id
          && a.uuid == key.uuid
          && a.auth_state == AuthState::Authenticated
      })
      .ok_or("原 Muse 账号未登录")?;
    SessionManager::resolve_account_effective_proxy(&locked.store, a)?
  };
  let cookie = mgr
    .read_protocol_cookie_header_for_key(app, key)
    .await
    .map_err(|_| "无法读取原账号登录状态")?;
  if cookie.trim().is_empty() {
    return Err("请重新登录原 Muse 账号".into());
  }
  Ok((proxy, cookie))
}

fn key(t: &Value) -> AccountKey {
  AccountKey {
    provider_id: crate::providers::ProviderId::muse(),
    uuid: field(t, "accountId").into(),
  }
}

fn media_limit(t: &Value) -> usize {
  if t["kind"] == "video" {
    MAX_VIDEO
  } else {
    MAX_IMAGE
  }
}

// Keep server locators out of task lists, CSV exports and client-controlled retry arguments.
fn deliveries(root: &Path) -> Result<rusqlite::Connection, String> {
  let db =
    rusqlite::Connection::open(root.join("board-work.sqlite3")).map_err(|e| e.to_string())?;
  db.execute_batch(
    "CREATE TABLE IF NOT EXISTS studio_delivery(task TEXT PRIMARY KEY, parts TEXT NOT NULL)",
  )
  .map_err(|e| e.to_string())?;
  Ok(db)
}

fn store_output(root: &Path, t: &Value, index: usize, name: Option<&str>, bytes: &[u8]) -> Out {
  if bytes.is_empty() || bytes.len() > media_limit(t) {
    return Err("原件为空或超过大小限制".into());
  }
  let path = root.join(format!("{}.part", Uuid::new_v4().simple()));
  let mut f = fs::File::create_new(&path).map_err(|e| e.to_string())?;
  let written = f.write_all(bytes);
  drop(f);
  let result = written.map_err(|e| e.to_string()).and_then(|_| {
    archive_verified(
      root,
      t,
      &path,
      &format!("output-{}-{}", index + 1, field(t, "id")),
      name,
    )
  });
  let _ = fs::remove_file(path);
  result
}

fn deliver(
  root: &Path,
  t: &mut Value,
  mut parts: Vec<Value>,
  data: Vec<(usize, Vec<u8>)>,
) -> Result<(), String> {
  let mut reason = "未收到目标类型的原件，请核对原会话".to_string();
  for (index, bytes) in data {
    let part = parts.get_mut(index).ok_or("原件序号无效")?;
    match store_output(root, t, index, part["name"].as_str(), &bytes) {
      Ok(output) => *part = json!({"output":output}),
      Err(e) => reason = e,
    }
  }
  let pending: Vec<_> = parts
    .iter()
    .enumerate()
    .filter_map(|(i, p)| {
      (p["output"].is_null() && (p["path"].is_string() || p["url"].is_string())).then_some(i)
    })
    .collect();
  let outputs: Vec<_> = parts
    .iter()
    .filter_map(|p| p.get("output").cloned())
    .collect();
  t["downloadPending"] = json!(pending);
  t["assetIds"] = json!([]);
  if !pending.is_empty() {
    deliveries(root)?
      .execute(
        "INSERT OR REPLACE INTO studio_delivery(task,parts) VALUES(?1,?2)",
        rusqlite::params![field(t, "id"), json!(parts).to_string()],
      )
      .map_err(|e| e.to_string())?;
    failed(
      t,
      "download",
      "原件下载或校验失败，可仅重新下载，不会再次生成",
    );
  } else if outputs.is_empty() || outputs.len() != parts.len() {
    failed(t, "output", &reason);
  } else {
    if let Some(parent) = t["extendId"].as_str() {
      let source = workspace::get(root, parent)?;
      let before = source["result"]["media"][0]["durationMs"].as_u64();
      let after = outputs[0]["durationMs"].as_u64();
      if outputs.len() != 1
        || before
          .zip(after)
          .is_none_or(|(a, b)| b < a.saturating_add(1000))
      {
        failed(
          t,
          "duration",
          "未能确认唯一且至少增长一秒的完整视频，请核对片段",
        );
        t["result"]["media"] = json!(outputs);
        return Ok(());
      }
    }
    for output in &outputs {
      // A previously downloaded part may have changed while the rest were pending.
      if t["failureStage"] == "download" {
        asset_library::open_path(&root.join("asset_library"), field(output, "assetId"))?;
      } else {
        asset_library::metadata_path(&root.join("asset_library"), field(output, "assetId"))?;
      }
    }
    t["assetIds"] = Value::Array(outputs.iter().map(|o| o["assetId"].clone()).collect());
    t["messageId"] = t["studioNode"].clone();
    t["status"] = json!("done");
    t["failureStage"] = Value::Null;
    t["result"]["error"] = Value::Null;
  }
  t["result"]["media"] = json!(outputs);
  Ok(())
}

fn complete(root: &Path, t: &mut Value, media: Vec<MuseStudioMediaItem>) -> Result<(), String> {
  let mut parts = Vec::new();
  let mut data = Vec::new();
  for item in media.into_iter().filter(|m| t["kind"] == m.kind) {
    if let Some(bytes) = item.bytes {
      data.push((parts.len(), bytes));
    }
    let url = item
      .remote_url
      .filter(|u| crate::protocol_client::is_safe_public_url(u, true));
    parts.push(json!({"name":item.name,"path":item.remote_path,"url":url,"mime":item.mime_type}));
  }
  deliver(root, t, parts, data)
}

async fn redownload(app: &tauri::AppHandle, mgr: &SessionManager, root: &Path, t: Value) -> Out {
  if t["status"] == "done" {
    return Ok(t);
  }
  if t["status"] != "needs_review" || t["failureStage"] != "download" {
    return Err("没有待下载的原件".into());
  }
  let id = field(&t, "id");
  let raw: String = deliveries(root)?
    .query_row(
      "SELECT parts FROM studio_delivery WHERE task=?1",
      [id],
      |r| r.get(0),
    )
    .map_err(|_| "缺少原件记录")?;
  let parts: Vec<Value> = serde_json::from_str(&raw).map_err(|_| "原件记录损坏")?;
  let (proxy, cookie) = connection(app, mgr, &key(&t)).await?;
  let mut data = Vec::new();
  for (i, part) in parts.iter().enumerate() {
    if !part["output"].is_null() {
      continue;
    }
    if let Ok((bytes, _)) = protocol_muse::download_studio_muse_media(
      proxy.as_ref(),
      &cookie,
      part["path"].as_str(),
      part["url"].as_str(),
      part["mime"].as_str(),
      media_limit(&t),
    )
    .await
    {
      data.push((i, bytes));
    }
  }
  let mut next = t.clone();
  deliver(root, &mut next, parts, data)?;
  persist(root, &t, &next)?;
  if next["failureStage"] != "download" {
    deliveries(root)?
      .execute("DELETE FROM studio_delivery WHERE task=?1", [id])
      .map_err(|e| e.to_string())?;
  }
  Ok(next)
}

fn account_held(policy: &Value, t: &Value) -> bool {
  let mode = &policy["modes"][field(t, "accountId")];
  // A deferred takeover waits for this reservation, including any approval round trip.
  let finishing = matches!(
    field(t, "status"),
    "running" | "submitted" | "waiting_approval"
  );
  (!mode.is_null() && !(mode == "afterCurrent" && finishing))
    || policy["proxyFailures"]
      .as_array()
      .is_some_and(|a| a.contains(&t["accountId"]))
}

fn available(root: &Path, t: &Value) -> Result<(), String> {
  let uid = field(t, "accountId");
  crate::employee_remote::available(root, "", uid)?;
  if account_held(&workspace::schedule_read(root)?, t) {
    return Err("原账号暂停、人工接管或代理不可用".into());
  }
  if t["caller"] != "board" && !crate::agent_access::active(root, field(t, "caller")) {
    return Err("调用方授权已失效".into());
  }
  Ok(())
}

fn checkpoint(root: &Path, id: &str, sid: &str, node: &str) -> Result<(), String> {
  let old = workspace::get(root, id)?;
  if old["status"] != "running"
    || !old["studioNode"].is_null()
    || sid.is_empty()
    || node.is_empty()
    || old["topicId"].as_str().is_some_and(|s| s != sid)
  {
    return Err("提交已取消或原会话不匹配".into());
  }
  // Uploads may take minutes. A transfer or takeover may have started since the claim.
  available(root, &old)?;
  let mut t = old.clone();
  t["topicId"] = json!(sid);
  t["studioNode"] = json!(node);
  t["status"] = json!("submitted");
  persist(root, &old, &t)
}

fn outcome(root: &Path, id: &str, result: MuseStudioOutcome) -> Out {
  let old = workspace::get(root, id)?;
  if !matches!(field(&old, "status"), "running" | "submitted") {
    return Ok(old);
  }
  let mut t = old.clone();
  t["approval"] = Value::Null;
  match result {
    MuseStudioOutcome::Completed {
      session_id,
      request_node_id,
      text,
      media,
    } if old["topicId"] == session_id
      && old["studioNode"] == request_node_id
      && !session_id.is_empty()
      && !request_node_id.is_empty() =>
    {
      t["result"] = json!({"content":text});
      if complete(root, &mut t, media).is_err() {
        failed(&mut t, "archive", "原件归档失败，请核对磁盘和素材库");
      }
    }
    MuseStudioOutcome::NeedsApproval {
      session_id,
      request_node_id,
      approval,
    } if old["topicId"] == session_id
      && old["studioNode"] == request_node_id
      && approval.provider == "muse"
      && !approval.approval_id.is_empty()
      && approval
        .conversation_id
        .as_deref()
        .is_none_or(|id| id == session_id) =>
    {
      t["approval"] = json!(approval);
      t["status"] = json!("waiting_approval");
    }
    MuseStudioOutcome::FailedBeforeSubmit(_) | MuseStudioOutcome::NeedsAuth(_)
      if old["studioNode"].is_null() =>
    {
      failed(
        &mut t,
        "before_submit",
        "提交前失败，请核对登录状态、代理和参考图",
      )
    }
    _ => failed(
      &mut t,
      "submitted",
      "提交结果未知，请先核对原会话，切勿重复生成",
    ),
  }
  persist(root, &old, &t)?;
  Ok(t)
}

async fn execute(
  app: tauri::AppHandle,
  mgr: Arc<SessionManager>,
  task: Value,
  prompt: String,
  files: Vec<DirectUploadAttachment>,
  decision: Option<String>,
) -> Result<(), String> {
  let root = mgr.app_data_dir().await;
  let id = field(&task, "id");
  let owner = key(&task);
  let _turn = mgr.lock_muse_turn(&owner).await;
  if workspace::get(&root, id)? != task {
    return Ok(());
  }
  let (proxy, cookie) = match connection(&app, &mgr, &owner)
    .await
    .and_then(|c| available(&root, &task).map(|_| c))
  {
    Ok(c) => c,
    Err(reason) => {
      let mut t = task.clone();
      if decision.is_some() {
        t["status"] = json!("waiting_approval");
        t["result"]["error"] = json!(reason);
      } else {
        failed(&mut t, "before_submit", &reason);
      }
      return persist(&root, &task, &t);
    }
  };
  let result = if let Some(choice) = decision {
    let a = &task["approval"];
    protocol_muse::resolve_studio_muse_approval_and_resume(
      proxy.as_ref(),
      &cookie,
      field(&task, "topicId"),
      field(&task, "studioNode"),
      field(a, "approvalId"),
      &choice,
      a["messageRevision"].as_i64(),
      None,
      900,
      false,
      media_limit(&task),
      task["kind"].as_str(),
      None,
    )
    .await
  } else {
    let params = MuseStudioSendParams {
      account_uuid: owner.uuid,
      proxy_url: proxy,
      cookie_header: cookie,
      session_id: task["topicId"].as_str().map(str::to_owned),
      session_title: format!("Studio {id}"),
      request_node_id: Uuid::new_v4().to_string(),
      prompt,
      attachments: files,
      hard_timeout_secs: 900,
      allow_thumbnail_fallback: false,
      max_media_bytes: media_limit(&task),
      auto_approve: false,
      expected_media_kind: task["kind"].as_str().map(str::to_owned),
    };
    let data_root = &root;
    protocol_muse::send_studio_muse_request(params, None, |sid, node| async move {
      let _reservation = workspace::GATE.lock().await;
      checkpoint(data_root, id, &sid, &node)
    })
    .await
  };
  outcome(&root, id, result)?;
  Ok(())
}

fn launch(
  app: &tauri::AppHandle,
  mgr: &Arc<SessionManager>,
  task: &Value,
  prompt: String,
  files: Vec<DirectUploadAttachment>,
  decision: Option<String>,
) {
  let (app, mgr, t) = (app.clone(), mgr.clone(), task.clone());
  tauri::async_runtime::spawn(async move {
    if execute(app.clone(), mgr.clone(), t.clone(), prompt, files, decision)
      .await
      .is_err()
    {
      let root = mgr.app_data_dir().await;
      if let Ok(old) = workspace::get(&root, field(&t, "id")) {
        if matches!(field(&old, "status"), "submitted" | "running") {
          let mut next = old.clone();
          failed(&mut next, "interrupted", "处理结果时中断，请先核对任务");
          let _ = persist(&root, &old, &next);
        }
      }
    }
    mgr.notify_workspace_result(&app, field(&t, "id")).await;
  });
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
    return refresh(root, old);
  }
  let prompt = input.instruction();
  let mut send = info.clone();
  send["prompt"] = json!(prompt);
  let ids = input.reference_ids;
  // Queues poll while paused. Avoid repeatedly decoding large reference images.
  if !ids.is_empty() && workspace::schedule_read(root)?["paused"] == true {
    return Err("工作台已暂停派发".into());
  }
  let library = root.join("asset_library");
  let files = tauri::async_runtime::spawn_blocking(move || attachments(&library, &ids))
    .await
    .map_err(|e| e.to_string())??;
  // Serialize only the claim, never the media stream or the wait for human approval.
  let _guard = workspace::GATE.lock().await;
  if let Some(old) = replay(root, caller, &info)? {
    return refresh(root, old);
  }
  let source = input
    .extend_id
    .as_ref()
    .map(|id| workspace::get(root, id))
    .transpose()?;
  let requested = match &source {
    Some(t) => extension_source(t, caller, &input.account_id)?,
    None => input.account_id.as_str(),
  };
  let snap = mgr.get_snapshot().await;
  let mut accounts = snap.accounts.clone();
  let policy = workspace::schedule_read(root)?;
  let reserved = workspace::reservations(root)?;
  let busy_ids = reserved["accounts"]
    .as_array()
    .ok_or("无法读取账号占用状态")?;
  accounts.retain(|a| {
    !busy_ids.iter().any(|id| id == &a.uuid)
      && policy["modes"][&a.uuid].is_null()
      && !policy["proxyFailures"]
        .as_array()
        .is_some_and(|ids| ids.contains(&json!(a.uuid)))
      && !workspace::depleted(a)
  });
  if busy_ids.iter().any(|id| id == requested) {
    return Err("指定账号繁忙，请等待创作任务结束".into());
  }
  let uid = account(
    &accounts,
    &snap.cue_direct_chats,
    requested,
    input.kind == "video",
  )?;
  workspace::check_dispatch(root, &snap, &uid, &input.kind, "")?;
  if let Some(t) = source {
    check_source(root, &t, caller)?;
    info["topicId"] = t["topicId"].clone();
  }
  info["requestedAccountId"] = json!(input.account_id);
  info["accountId"] = json!(uid);
  info["provider"] = json!("muse");
  info["studioProtocol"] = json!(true);
  info["sendPath"] = json!("studio");
  info["studioRun"] = json!(instance());
  info["hasUploads"] = json!(!files.is_empty());
  let (old, fresh) = workspace::claim(root, caller, &send, info)?;
  if !fresh {
    return Ok(old);
  }
  let mut t = old.clone();
  t["status"] = json!("running");
  persist(root, &old, &t)?;
  launch(app, mgr, &t, prompt, files, None);
  Ok(t)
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
  if task["studioProtocol"] == true {
    if task["status"] != "running" || !task["studioNode"].is_null() {
      return Err("已提交至 Muse，无法撤回。可以停止后续步骤，当前任务将继续跟踪。".into());
    }
    let mut next = task.clone();
    next["status"] = json!("cancelled");
    persist(root, &task, &next)?;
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
    "studio_create" => {
      let request = field(&args, "requestId").trim().to_owned();
      match create(app, mgr, caller, &root, args).await {
        Err(e) if caller == "board" && !request.is_empty() => {
          if workspace::list(&root)?
            .iter()
            .any(|t| t["caller"] == caller && t["requestId"] == request)
          {
            Err(e)
          } else {
            Err(format!("提交前失败 · {e}"))
          }
        }
        result => result,
      }
    }
    "studio_pending" if caller == "board" => {
      let mut pending = Vec::new();
      for row in workspace::list(&root)?
        .into_iter()
        .filter(|t| t["studioProtocol"] == true)
      {
        let t = refresh(&root, row)?;
        if t["failureStage"] == "download" || t["status"] == "waiting_approval" {
          pending.push(json!({"id":t["id"],"accountId":t["accountId"],"prompt":t["prompt"],"kind":t["kind"],"approval":t["approval"],"status":t["status"],"downloadPending":t["downloadPending"]}));
        }
      }
      Ok(Value::Array(pending))
    }
    "studio_get" | "studio_source" | "studio_redownload" | "studio_approve" => {
      let t = refresh(&root, workspace::get(&root, field(&args, "id"))?)?;
      let owner = field(&t, "caller");
      if !owned(&t, caller)
        && !(caller == "board"
          && owned(&t, owner)
          && matches!(action, "studio_approve" | "studio_redownload")
          && crate::agent_access::active(&root, owner))
      {
        return Err("找不到当前调用方的 Studio 任务".into());
      }
      match action {
        "studio_source" => {
          check_source(&root, &t, caller)?;
          Ok(t)
        }
        "studio_redownload" => {
          let _turn = mgr.lock_muse_turn(&key(&t)).await;
          available(&root, &t)?;
          let current = workspace::get(&root, field(&t, "id"))?;
          if current != t {
            return Err("任务状态已变化，请刷新核对".into());
          }
          redownload(app, mgr, &root, t).await
        }
        "studio_approve" if caller == "board" => {
          let choice = field(&args, "decision");
          let a = &t["approval"];
          if t["status"] != "waiting_approval"
            || t["studioProtocol"] != true
            || field(a, "approvalId").is_empty()
            || args["approvalId"] != a["approvalId"]
            || choice.is_empty()
            || choice.to_ascii_lowercase().contains("always")
            || !a["options"]
              .as_array()
              .is_some_and(|opts| opts.iter().any(|o| o["decision"] == choice))
          {
            return Err("审批已变更或选项无效，请重新核对".into());
          }
          let _reservation = workspace::GATE.lock().await;
          available(&root, &t)?;
          let mut next = t.clone();
          next["status"] = json!("running");
          next["studioRun"] = json!(instance());
          persist(&root, &t, &next)?;
          launch(app, mgr, &next, String::new(), vec![], Some(choice.into()));
          Ok(next)
        }
        _ => Ok(t),
      }
    }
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
    f.read_exact(&mut header[..8])
      .map_err(|_| "视频文件不完整")?;
    let size = match u32::from_be_bytes(header[..4].try_into().unwrap()) {
      0 => len - offset,
      1 => {
        f.read_exact(&mut header[8..16])
          .map_err(|_| "视频文件不完整")?;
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
  let stem = file
    .split('.')
    .next()
    .unwrap_or_default()
    .to_ascii_uppercase();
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
  if !meta.is_file() || meta.len() == 0 || item.size_bytes.is_some_and(|s| s > 0 && s != meta.len())
  {
    return Err("媒体文件为空或不完整".into());
  }
  archive_verified(root, t, &path, file, item.name.as_deref())
}

fn archive_verified(root: &Path, t: &Value, path: &Path, file: &str, name: Option<&str>) -> Out {
  let video = t["kind"] == "video";
  let (mime, ext) = if video {
    video_type(path)?
  } else {
    image_type(&read_image(path)?)?
  };
  let id = field(t, "id");
  let source = ArchiveSource {
    original_name: media_name(name.unwrap_or(file), ext),
    mime_type: mime.into(),
    provider_id: Some("muse".into()),
    account_uuid: Some(field(t, "accountId").into()),
    source_kind: "studio".into(),
    source_id: id.into(),
    source_message_id: t["studioNode"]
      .as_str()
      .unwrap_or(field(t, "messageId"))
      .into(),
    cache_file: file.into(),
    task_id: Some(id.into()),
  };
  let library = root.join("asset_library");
  let asset = asset_library::archive(&library, path, &source)?;
  let archived = asset_library::open_path(&library, &asset.id)?;
  let duration = video.then(|| duration_ms(&archived)).flatten();
  Ok(
    json!({"assetId":asset.id,"kind":t["kind"],"name":asset.name,"local_path":archived,"mime_type":asset.mime_type,"size_bytes":asset.size_bytes,"durationMs":duration}),
  )
}

pub fn finish(root: &Path, t: &mut Value, m: &GroupChatMessage) -> Result<(), String> {
  if t["status"] != "done" || !matches!(field(t, "kind"), "image" | "video") {
    return Ok(());
  }
  let mut output = Vec::new();
  let mut incomplete = false;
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
        Err(error) => {
          incomplete = true;
          reason = error;
        }
      }
    }
  }
  // An archive failure can be retried on refresh, but must never dispatch a second generation.
  if incomplete || output.is_empty() {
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

  fn claimed(root: &Path, kind: &str) -> Value {
    let (mut t, _) = workspace::claim(
      root,
      "board",
      &json!({}),
      json!({
        "kind":kind,"accountId":"a","provider":"muse","studioProtocol":true,"studioRun":instance()
      }),
    )
    .unwrap();
    t["status"] = json!("running");
    workspace::save(root, &t).unwrap();
    t
  }

  fn part(bytes: Option<Vec<u8>>) -> MuseStudioMediaItem {
    MuseStudioMediaItem {
      kind: "image".into(),
      name: Some("same.png".into()),
      mime_type: Some("image/png".into()),
      remote_path: Some("/workspace/private.png".into()),
      remote_url: None,
      bytes,
      download_error: None,
    }
  }

  #[test]
  fn partial_delivery_keeps_index_and_original_until_missing_bytes_arrive() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let task = claimed(root, "image");
    let id = field(&task, "id");
    checkpoint(root, id, "session", "node").unwrap();
    let t = outcome(
      root,
      id,
      MuseStudioOutcome::Completed {
        session_id: "session".into(),
        request_node_id: "node".into(),
        text: "answer".into(),
        media: vec![part(Some(image_bytes())), part(None)],
      },
    )
    .unwrap();
    assert_eq!(t["status"], "needs_review");
    assert_eq!(t["downloadPending"], json!([1]));
    assert!(!t.to_string().contains("private.png"));
    let raw: String = deliveries(root)
      .unwrap()
      .query_row(
        "SELECT parts FROM studio_delivery WHERE task=?1",
        [id],
        |r| r.get(0),
      )
      .unwrap();
    let parts: Vec<Value> = serde_json::from_str(&raw).unwrap();
    assert!(parts[0]["path"].is_null());
    assert_eq!(parts[1]["path"], "/workspace/private.png");
    let mut next = t.clone();
    deliver(root, &mut next, parts, vec![(1, image_bytes())]).unwrap();
    persist(root, &t, &next).unwrap();
    assert_eq!(next["status"], "done");
    assert_eq!(next["assetIds"][0], t["result"]["media"][0]["assetId"]);
    assert_ne!(next["assetIds"][0], next["assetIds"][1]);
    assert_eq!(workspace::list(root).unwrap().len(), 1);
    assert_eq!(next["messageId"], "node");
    assert!(persist(root, &t, &task).is_err());
  }

  #[test]
  fn deferred_takeover_allows_only_the_current_job_to_finish() {
    let mut policy = json!({"modes":{"a":"afterCurrent"},"proxyFailures":[]});
    let mut task = json!({"accountId":"a","status":"waiting_approval"});
    assert!(!account_held(&policy, &task));
    task["status"] = json!("running");
    assert!(!account_held(&policy, &task));
    policy["proxyFailures"] = json!(["a"]);
    assert!(account_held(&policy, &task));
    policy["proxyFailures"] = json!([]);
    task["status"] = json!("needs_review");
    assert!(account_held(&policy, &task));
    task["status"] = json!("waiting_approval");
    for mode in ["now", "paused"] {
      policy["modes"]["a"] = json!(mode);
      assert!(account_held(&policy, &task));
    }
  }

  #[test]
  fn reservations_release_interrupted_studio_jobs_and_keep_pending_approvals() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut live = claimed(root, "image");
    assert_eq!(
      workspace::reservations(root).unwrap(),
      json!({"accounts":["a"],"running":1})
    );
    live["status"] = json!("waiting_approval");
    workspace::save(root, &live).unwrap();
    for submitted in [false, true] {
      let mut old = claimed(root, "video");
      old["studioRun"] = json!("previous");
      old["accountId"] = json!("b");
      if submitted {
        old["status"] = json!("submitted");
        old["studioNode"] = json!("node");
      }
      workspace::save(root, &old).unwrap();
      assert_eq!(
        workspace::reservations(root).unwrap(),
        json!({"accounts":["a"],"running":0})
      );
      let current = workspace::get(root, field(&old, "id")).unwrap();
      assert_eq!(
        current["status"],
        if submitted { "needs_review" } else { "failed" }
      );
    }
  }

  #[test]
  fn restart_distinguishes_checkpoint_and_rejects_stale_or_mismatched_submissions() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for submitted in [false, true] {
      let mut t = claimed(root, "video");
      t["studioRun"] = json!("previous");
      t["topicId"] = json!("source");
      workspace::save(root, &t).unwrap();
      let id = field(&t, "id");
      assert!(checkpoint(root, id, "wrong", "node").is_err());
      if submitted {
        checkpoint(root, id, "source", "node").unwrap();
      }
      let current = refresh(root, workspace::get(root, id).unwrap()).unwrap();
      assert_eq!(
        current["status"],
        if submitted { "needs_review" } else { "failed" }
      );
      assert!(checkpoint(root, id, "source", "node").is_err());
    }
  }

  #[test]
  fn text_only_and_cross_session_replies_are_never_delivered() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (session, node, media) in [
      ("s", "n", vec![]),
      ("s", "other", vec![part(Some(image_bytes()))]),
      ("bad", "n", vec![part(Some(image_bytes()))]),
    ] {
      let t = claimed(root, "image");
      let id = field(&t, "id");
      checkpoint(root, id, "s", "n").unwrap();
      let result = outcome(
        root,
        id,
        MuseStudioOutcome::Completed {
          session_id: session.into(),
          request_node_id: node.into(),
          text: "ok".into(),
          media,
        },
      )
      .unwrap();
      assert_eq!(result["status"], "needs_review");
      assert!(!result["assetIds"].as_array().is_some_and(|v| !v.is_empty()));
    }
    assert!(!root.join("asset_library").exists());
  }

  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  #[test]
  fn downscaling_only_changes_the_upload_copy() {
    let dir = tempfile::tempdir().unwrap();
    let mut original = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(5000, 16)
      .write_to(&mut original, image::ImageFormat::Png)
      .unwrap();
    let bytes = original.into_inner();
    let row = reference(
      dir.path(),
      &json!({"name":"wide.png","mimeType":"image/png","data":STANDARD.encode(&bytes)}),
    )
    .unwrap();
    let library = dir.path().join("asset_library");
    let id = field(&row, "id");
    let files = attachments(&library, &[id.into()]).unwrap();
    let upload = STANDARD.decode(&files[0].data_base64).unwrap();
    assert_eq!(image::load_from_memory(&upload).unwrap().width(), 3072);
    assert_eq!(
      fs::read(asset_library::open_path(&library, id).unwrap()).unwrap(),
      bytes
    );
  }

  fn task() -> Value {
    json!({"id":"t","caller":"local","accountId":"a","provider":"muse","messageId":"m","topicId":"topic","kind":"image","status":"done","result":{"content":"answer"}})
  }

  fn message(kind: &str, file: &str) -> GroupChatMessage {
    serde_json::from_value(json!({"id":"m","role":"assistant","status":"done","media":[{"kind":kind,"url":"","localPath":file,"name":"output"}]})).unwrap()
  }

  #[test]
  fn two_steps_use_one_session_and_require_longer_outputs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut previous = Value::Null;
    for (step, duration) in [10000u32, 20000, 30000, 30000].into_iter().enumerate() {
      let mut t = claimed(root, "video");
      if step > 0 {
        assert!(check_source(root, &previous, "board").is_ok());
        t["extendId"] = previous["id"].clone();
        t["topicId"] = previous["topicId"].clone();
        workspace::save(root, &t).unwrap();
        assert!(check_source(root, &previous, "board").is_err());
      }
      let id = field(&t, "id");
      let node = format!("node-{step}");
      checkpoint(root, id, "session", &node).unwrap();
      let mut bytes = b"\0\0\0\x10ftypisom0000\0\0\0@moov\0\0\0\x28mvhd".to_vec();
      let mut header = [0u8; 32];
      header[12..16].copy_from_slice(&1000u32.to_be_bytes());
      header[16..20].copy_from_slice(&duration.to_be_bytes());
      bytes.extend(header);
      bytes.extend_from_slice(b"hdlr00000000vide\0\0\0\x18mdat0123456789abcdef");
      let media = vec![MuseStudioMediaItem {
        kind: "video".into(),
        name: Some("clip.mp4".into()),
        mime_type: Some("video/mp4".into()),
        bytes: Some(bytes),
        remote_url: None,
        remote_path: None,
        download_error: None,
      }];
      let next = outcome(
        root,
        id,
        MuseStudioOutcome::Completed {
          session_id: "session".into(),
          request_node_id: node,
          text: String::new(),
          media,
        },
      )
      .unwrap();
      assert_eq!(next["result"]["media"][0]["durationMs"], duration);
      if step == 3 {
        assert_eq!(next["failureStage"], "duration");
        assert_eq!(next["status"], "needs_review");
      } else {
        assert_eq!(next["status"], "done");
        assert_ne!(next["assetIds"][0], previous["assetIds"][0]);
        previous = next;
      }
    }
    assert_eq!(
      asset_library::handle(root, "asset_list", json!({}))
        .unwrap()
        .as_array()
        .unwrap()
        .len(),
      4
    );
  }

  #[test]
  fn reference_is_archived_before_upload_and_accepts_only_image_ids() {
    let dir = tempfile::tempdir().unwrap();
    let args =
      json!({"name":"../ref.png","mimeType":"image/png","data":STANDARD.encode(image_bytes())});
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
  fn partial_cache_delivery_waits_for_every_matching_attachment() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("media_cache");
    fs::create_dir(&cache).unwrap();
    fs::write(cache.join("a.png"), image_bytes()).unwrap();
    let mut m = message("image", "a.png");
    m.media.extend(message("image", "b.png").media);
    let mut t = task();
    finish(root, &mut t, &m).unwrap();
    assert_eq!(t["status"], "needs_review");
    assert_eq!(t["assetIds"], json!([]));
    fs::write(cache.join("b.png"), image_bytes()).unwrap();
    let mut retry = task();
    finish(root, &mut retry, &m).unwrap();
    assert_eq!(retry["status"], "done");
    assert_eq!(retry["assetIds"].as_array().unwrap().len(), 2);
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
      b"\0\0\0\x10ftypisom0000\0\0\0\x18moovhdlr00000000soun\0\0\0\x18mdat0123456789abcdef"
        .to_vec();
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
    let dir = tempfile::tempdir().unwrap();
    assert!(check_source(dir.path(), &t, "local").is_err());
    t["studioProtocol"] = json!(true);
    t["studioNode"] = json!("node");
    t["topicId"] = Value::Null;
    assert!(check_source(dir.path(), &t, "local").is_err());
    t["topicId"] = json!("session");
    t["assetIds"] = json!(["clip1", "clip2"]);
    assert!(check_source(dir.path(), &t, "local").is_err());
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
    assert_eq!(
      replay(root, "local", &json!(input)).unwrap().unwrap(),
      claimed
    );
    assert!(replay(root, "other", &json!(input)).unwrap().is_none());
    let mut changed = json!(input);
    changed["project"] = json!("different");
    assert!(replay(root, "local", &changed).is_err());
    assert_eq!(workspace::list(root).unwrap().len(), 1);
    changed["messageId"] = json!("untrusted");
    assert!(Create::parse(changed).is_err());
  }
}
