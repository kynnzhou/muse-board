use crate::{
  session_manager::{ManagerSnapshot, SessionManager},
  storage::{now_ms, GroupChatMessage, GroupReplyStatus},
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tauri::AppHandle;
use uuid::Uuid;

#[path = "task_scheduler.rs"]
mod scheduler;

pub(crate) use scheduler::{check as check_dispatch, depleted, reservations, GATE};
pub(crate) fn schedule_read(root: &Path) -> Out {
  scheduler::configure(root, &json!({}))
}

type Out = Result<Value, String>;
fn err(e: rusqlite::Error) -> String {
  format!("任务库操作失败: {e}")
}
// Keep the index predicate identical to the scheduler's reservation query.
const RESERVED: &str = "json_extract(body,'$.status') IN ('running','submitted','waiting_approval')
  AND (json_extract(body,'$.isolated')=1 OR json_extract(body,'$.studioProtocol')=1)";
fn db(root: &Path) -> Result<Connection, String> {
  let db = Connection::open(root.join("board-work.sqlite3")).map_err(err)?;
  db.execute_batch(&format!(
    "CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY,caller TEXT NOT NULL,request TEXT,signature TEXT,body TEXT NOT NULL,UNIQUE(caller,request));
     CREATE INDEX IF NOT EXISTS work_active ON work(json_extract(body,'$.status')) WHERE {RESERVED};"
  )).map_err(err)?;
  Ok(db)
}
pub fn field<'a>(v: &'a Value, k: &str) -> &'a str {
  v[k].as_str().unwrap_or("")
}
fn decode(s: String) -> Out {
  serde_json::from_str(&s).map_err(|e| e.to_string())
}
fn request_id(args: &Value) -> Result<Option<&str>, String> {
  // Replay and claim must agree on the key even when clients send both spellings.
  let mut request = None;
  for key in ["requestId", "request_id"] {
    if let Some(value) = args.get(key) {
      let id = value.as_str().unwrap_or_default().trim();
      if id.is_empty() || id.len() > 160 || request.is_some_and(|old| old != id) {
        return Err("无效的请求编号".into());
      }
      request = Some(id);
    }
  }
  Ok(request)
}
pub fn replay(root: &Path, caller: &str, args: &Value) -> Result<Option<Value>, String> {
  let Some(request) = request_id(args)? else {
    return Ok(None);
  };
  // Existing claims are never deleted, including after manual removal.
  if db(root)?
    .query_row(
      "SELECT EXISTS(SELECT 1 FROM work WHERE caller=?1 AND request=?2)",
      params![caller, request],
      |r| r.get::<_, bool>(0),
    )
    .map_err(err)?
  {
    return claim(root, caller, args, json!({})).map(|(t, _)| Some(t));
  }
  Ok(None)
}
// Claim before sending. Interrupted requests stay visible and must not be replayed.
pub fn claim(
  root: &Path,
  caller: &str,
  args: &Value,
  mut body: Value,
) -> Result<(Value, bool), String> {
  use sha2::{Digest, Sha256};
  let request = request_id(args)?;
  let mut input = args.clone();
  if let Some(map) = input.as_object_mut() {
    for k in [
      "request_id",
      "requestId",
      "wait_timeout_secs",
      "wait_seconds",
    ] {
      map.remove(k);
    }
  }
  let signature = format!("{:x}", Sha256::digest(input.to_string()));
  let mut conn = db(root)?;
  let tx = conn
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(err)?;
  if let Some((saved, sig)) = tx
    .query_row(
      "SELECT body,signature FROM work WHERE caller=?1 AND request=?2",
      params![caller, request],
      |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )
    .optional()
    .map_err(err)?
  {
    if sig != signature {
      return Err("请求编号已用于不同任务".into());
    }
    let old = decode(saved)?;
    if old["status"] == "removed" {
      return Err("任务记录已移除，请使用新的请求编号".into());
    }
    return Ok((old, false));
  }
  let id = format!("mb_{}", Uuid::new_v4().simple());
  body["id"] = json!(id);
  body["code"] = json!(id);
  body["createdAt"] = json!(now_ms());
  body["status"] = json!("needs_review");
  body["caller"] = json!(caller);
  tx.execute(
    "INSERT INTO work(id,caller,request,signature,body) VALUES (?1,?2,?3,?4,?5)",
    params![id, caller, request, signature, body.to_string()],
  )
  .map_err(err)?;
  tx.commit().map_err(err)?;
  Ok((body, true))
}
pub fn save(root: &Path, task: &Value) -> Result<(), String> {
  let changed = db(root)?
    .execute(
      "UPDATE work SET body=?2 WHERE id=?1 AND caller=?3",
      params![field(task, "id"), task.to_string(), field(task, "caller")],
    )
    .map_err(err)?;
  if changed != 1 {
    return Err("找不到任务".into());
  }
  Ok(())
}
pub fn get(root: &Path, id: &str) -> Out {
  decode(
    db(root)?
      .query_row("SELECT body FROM work WHERE id=?1", [id], |r| r.get(0))
      .optional()
      .map_err(err)?
      .ok_or("找不到任务")?,
  )
}
pub fn list(root: &Path) -> Result<Vec<Value>, String> {
  query_tasks(root, "SELECT body FROM work WHERE json_extract(body,'$.status')!='removed' ORDER BY rowid DESC", [])
}

pub(crate) fn list_for_caller(root: &Path, caller: &str) -> Result<Vec<Value>, String> {
  query_tasks(root, "SELECT body FROM work WHERE caller=?1 AND json_extract(body,'$.status')!='removed' ORDER BY rowid DESC", [caller])
}

pub(crate) fn recent_local_tasks(root: &Path) -> Result<Vec<Value>, String> {
  // Walk backwards in rowid order, stopping at the limit without sorting all callers.
  query_tasks(root, "SELECT body FROM work NOT INDEXED WHERE json_extract(body,'$.caller') IN ('board','local-mcp')
    AND json_extract(body,'$.status')!='removed'
    ORDER BY rowid DESC LIMIT 200", [])
}

fn query_tasks(root: &Path, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Value>, String> {
  let conn = db(root)?;
  let mut q = conn.prepare(sql).map_err(err)?;
  let rows = q.query_map(args, |r| r.get(0)).map_err(err)?;
  rows.map(|s| decode(s.map_err(err)?)).collect()
}
fn find_reply<'a>(snap: &'a ManagerSnapshot, t: &Value) -> Option<&'a GroupChatMessage> {
  snap.cue_direct_chats.iter().find_map(|chat| scheduler::owned_reply(chat, t))
}
fn reply(root: &Path, m: &GroupChatMessage) -> Value {
  let media:Vec<_>=m.media.iter().map(|a|{
   let path=a.local_path.as_ref().filter(|n|Path::new(n).file_name().is_some_and(|name|name==n.as_str())).map(|n|root.join("media_cache").join(n)).filter(|p|p.is_file());
   json!({"name":a.name,"kind":a.kind,"local_path":path,"mime_type":a.mime_type,"size_bytes":a.size_bytes})
 }).collect();
  json!({"status":m.status,"content":m.content,"error":m.error,"media":media,"message_id":m.id,"sender_name":m.sender_name,"account_uuid":m.sender.as_ref().map(|s|&s.uuid)})
}
fn archive_files(root: &Path, t: &mut Value, m: &GroupChatMessage) {
  use crate::asset_library::{self, ArchiveSource};
  let mut ids = Vec::new();
  for item in &m.media {
    let Some(file) = item
      .local_path
      .as_deref()
      .filter(|s| asset_library::valid_cache_file(s))
    else {
      continue;
    };
    let source = ArchiveSource {
      original_name: item.name.clone().unwrap_or_else(|| file.into()),
      mime_type: item
        .mime_type
        .clone()
        .unwrap_or_else(|| "application/octet-stream".into()),
      provider_id: Some("muse".into()),
      account_uuid: Some(field(t, "accountId").into()),
      source_kind: "studio".into(),
      source_id: field(t, "id").into(),
      source_message_id: m.id.clone(),
      cache_file: file.into(),
      task_id: Some(field(t, "id").into()),
    };
    if let Ok(asset) = asset_library::archive(
      &root.join("asset_library"),
      &root.join("media_cache").join(file),
      &source,
    ) {
      ids.push(asset.id);
    }
  }
  if ids.len() != m.media.len() {
    t["result"]["archiveWarning"] = json!("部分附件未归档，请核对原会话")
  }
  t["assetIds"] = json!(ids);
}

// Delegate only an explicit text continuation. Never select an arbitrary label or handle approval.
fn follow_prompt(t: &Value) -> Option<&'static str> {
  let labels = t["choices"].as_array()?;
  if t["autonomous"] != true
    || t["kind"] != "employee"
    || t["status"] != "done"
    || t["followCount"].as_u64().unwrap_or(0) >= 6
    || labels.is_empty()
    || labels.len() > 3
    || t["result"]["media"]
      .as_array()
      .is_some_and(|v| !v.is_empty())
  {
    return None;
  }
  let mut proceed = false;
  for label in labels {
    match label.as_str()?.trim().to_ascii_lowercase().as_str() {
      "继续" | "继续写作" | "继续回答" | "continue" | "continue writing" | "continue answer" => {
        proceed = true
      }
      "停止" | "结束" | "stop" | "finish" => (),
      _ => return None,
    }
  }
  proceed.then_some("请仅按原任务继续文字回答。不要代替用户选稿、授权、发布、付费或更改外部数据。需要确认时请停止。")
}
async fn follow(app: AppHandle, mgr: Arc<SessionManager>, id: String) -> Result<(), String> {
  let root = mgr.app_data_dir().await;
  let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1800);
  loop {
    if std::time::Instant::now() >= deadline {
      return Ok(());
    }
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    let snap = mgr.get_snapshot().await;
    let mut task = refresh(&root, &snap, get(&root, &id)?)?;
    if matches!(field(&task, "status"), "submitted" | "running") {
      continue;
    }
    let Some(prompt) = follow_prompt(&task) else {
      return Ok(());
    };
    let _guard = STAFF.lock().await;
    let caller = field(&task, "caller").to_owned();
    if caller != "board" && !crate::agent_access::active(&root, &caller) {
      return Ok(());
    }
    let uid = field(&task, "accountId").to_owned();
    if employee(&root, field(&task, "employeeId"))?["accountId"] != uid {
      return Ok(());
    }
    let ctx = context(&snap, &uid);
    original_topic(&task, &ctx)?;
    let _dispatch = scheduler::GATE.lock().await;
    scheduler::check(&root, &mgr.get_snapshot().await, &uid, "employee", field(&task, "employeeId"))?;
    let old = task.to_string();
    let mut turns = task["turns"].as_array().cloned().unwrap_or_default();
    turns.push(
      json!({"messageId":task["messageId"],"text":task["result"]["content"],"followup":prompt}),
    );
    task["followCount"] = json!(turns.len());
    task["turns"] = json!(turns);
    // The next turn consumes its budget before sending. A crash must not reset or repeat it.
    task["status"] = json!("needs_review");
    task["messageId"] = Value::Null;
    task["choices"] = Value::Null;
    if db(&root)?
      .execute(
        "UPDATE work SET body=?2 WHERE id=?1 AND body=?3",
        params![id, task.to_string(), old],
      )
      .map_err(err)?
      != 1
    {
      return Ok(());
    }
    let result = Box::pin(mgr.send_direct_message_checked(
      &app,
      "muse",
      &uid,
      prompt,
      None,
      Some(ctx.clone()),
      false,
      None,
    ))
    .await;
    if caller != "board" {
      crate::agent_access::log(&root, &caller, "task_followup", result.is_ok());
    }
    let next = context(&result?, &uid);
    if next[2].is_empty() || next[2] == ctx[2] {
      return Ok(());
    }
    linked(&root, &mut task, &next[2])?;
  }
}

fn direct_task_status(t: &Value, m: &GroupChatMessage) -> &'static str {
  match m.status {
    GroupReplyStatus::Cancelled => "cancelled",
    _ if m.task.as_ref().is_some_and(|v| v.submission_unconfirmed) => "needs_review",
    GroupReplyStatus::Done => "done",
    GroupReplyStatus::WaitingApproval => "waiting_approval",
    GroupReplyStatus::Error if t["sendPath"] == "protocol"
      && !matches!(field(t, "kind"), "image" | "video")
      && m.error.as_deref() != Some("已手动停止生成") => "needs_review",
    GroupReplyStatus::Error | GroupReplyStatus::NeedsAuth => "failed",
    _ => "running",
  }
}

pub fn refresh(root: &Path, snap: &ManagerSnapshot, mut t: Value) -> Out {
  if t["studioProtocol"] == true {
    return crate::studio::refresh(root, t);
  }
  if t["isolated"] == true {
    return scheduler::recover(root, t);
  }
  if matches!(field(&t, "status"), "done" | "failed" | "cancelled") || t["messageId"].is_null() {
    return Ok(t);
  }
  let before = t.clone();
  let status = if t["kind"] == "group" {
    let replies: Vec<_> = snap
      .group_chats
      .iter()
      .filter(|g| g.id == field(&t, "groupId"))
      .flat_map(|g| g.messages.iter())
      .filter(|m| {
        m.role != "user"
          && (m.reply_to_id.as_deref() == t["messageId"].as_str()
            || m
              .task
              .as_ref()
              .is_some_and(|a| a.user_msg_id == field(&t, "messageId")))
      })
      .map(|m| reply(root, m))
      .collect();
    let state = if replies.is_empty() {
      "needs_review"
    } else if replies.iter().any(|m| m["status"] == "waiting_approval") {
      "waiting_approval"
    } else if replies
      .iter()
      .any(|m| matches!(field(m, "status"), "queued" | "sending" | "streaming"))
    {
      "running"
    } else if replies.iter().all(|m| m["status"] == "done") {
      "done"
    } else {
      "failed"
    };
    t["result"] = json!({"replies":replies});
    state
  } else if let Some(m) = find_reply(snap, &t) {
    t["result"] = reply(root, m);
    t["choices"] = choices(&m.content);
    direct_task_status(&t, m)
  } else {
    "needs_review"
  };
  t["status"] = json!(status);
  if matches!(field(&t, "kind"), "image" | "video") {
    if let Some(m) = find_reply(snap, &t) {
      crate::studio::finish(root, &mut t, m)?;
    }
  }
  if status == "done" && matches!(field(&t, "kind"), "employee" | "chat") {
    if let Some(m) = find_reply(snap, &t) {
      archive_files(root, &mut t, m)
    }
  }
  if before != t {
    // Polling from another window must never overwrite a newer or manually resolved task.
    if db(root)?
      .execute(
        "UPDATE work SET body=?2 WHERE id=?1 AND body=?3",
        params![field(&t, "id"), t.to_string(), before.to_string()],
      )
      .map_err(err)?
      == 0
    {
      return get(root, field(&t, "id"));
    }
  }
  Ok(t)
}
pub fn linked(root: &Path, t: &mut Value, message: &str) -> Result<(), String> {
  // A late MCP send can finish after manual review or removal. Only link an open claim.
  let mut next = t.clone();
  next["messageId"] = json!(message);
  next["status"] = json!("submitted");
  if db(root)?
    .execute(
      "UPDATE work SET body=?1 WHERE id=?2 AND caller=?3
       AND json_extract(body,'$.status')='needs_review' AND json_extract(body,'$.messageId') IS NULL",
      params![next.to_string(), field(t, "id"), field(t, "caller")],
    )
    .map_err(err)?
    != 1
  {
    return Err("消息已提交，任务状态已变化，请核对原会话".into());
  }
  *t = next;
  Ok(())
}
pub fn context(snap: &ManagerSnapshot, uid: &str) -> [String; 3] {
  let chat = snap
    .cue_direct_chats
    .iter()
    .find(|c| c.account_uuid == uid && c.provider_id.as_ref().is_some_and(|p| p.is_muse()));
  [
    chat
      .and_then(|c| c.active_topic_id.clone())
      .unwrap_or_default(),
    chat.and_then(|c| c.thread_url.clone()).unwrap_or_default(),
    chat
      .and_then(|c| c.messages.last())
      .map(|m| m.id.clone())
      .unwrap_or_default(),
  ]
}
fn handoff_context(t: &Value) -> String {
  let excerpt = |s: &str| s.chars().take(800).collect::<String>();
  format!("员工换绑后接续任务。下列历史摘录仅作背景。\n原问题：{}\n原回复：{}",
    excerpt(field(t, "prompt")), excerpt(field(&t["result"], "content")))
}
pub async fn dispatch(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  args: &Value,
  mut info: Value,
  expected: Option<[String; 3]>,
  files: Option<Vec<crate::protocol_client::DirectUploadAttachment>>,
) -> Result<(Value, ManagerSnapshot), String> {
  let root = mgr.app_data_dir().await;
  let uid = field(&info, "accountId").to_owned();
  let prompt = field(args, "prompt");
  let handoff;
  let content = if let Some(summary) = info["handoffContext"].as_str() {
    if prompt.trim().is_empty() { return Err("请填写追问内容".into()); }
    handoff = format!("{summary}\n本次追问：{prompt}");
    handoff.as_str()
  } else { prompt };
  if content.trim().is_empty() || content.chars().count() > 60000 {
    return Err("请填写 1 至 60000 字的任务".into());
  }
  let _dispatch = scheduler::GATE.lock().await;
  let snap = mgr.get_snapshot().await;
  if let Some(existing) = replay(&root, caller, args)? {
    return Ok((existing, snap));
  }
  scheduler::check(&root, &snap, &uid, field(&info, "kind"), field(&info, "employeeId"))?;
  let ctx = expected.unwrap_or_else(|| context(&snap, &uid));
  info["sendPath"] = json!("protocol");
  info["hasUploads"] = json!(files.as_ref().is_some_and(|v| !v.is_empty()));
  info["provider"] = json!("muse");
  info["topicId"] = json!(ctx[0]);
  let (mut t, fresh) = claim(&root, caller, args, info)?;
  if !fresh {
    return Ok((t, snap));
  }
  let after = match Box::pin(mgr.send_direct_message_checked(
    app,
    "muse",
    &uid,
    content,
    files,
    Some(ctx.clone()),
    matches!(field(&t, "kind"), "image" | "video" | "employee" | "chat")
      && t["extendId"].is_null()
      && (t["handoff"] == true || (args["action"] != "task_reply"
        && (t["parentId"].is_null() || args["action"] == "task_rerun"))),
    None,
  ))
  .await
  {
    Ok(v) => v,
    Err(e) => {
      // The checked send returns errors only before the assistant message is queued.
      t["status"] = json!("failed");
      t["failureStage"] = json!("before_submit");
      t["result"] = json!({"error":e});
      save(&root, &t)?;
      return Err(e);
    }
  };
  let next = context(&after, &uid);
  if !next[2].is_empty() && next[2] != ctx[2] {
    t["topicId"] = json!(next[0]);
    linked(&root, &mut t, &next[2])?;
  }
  Ok((t, after))
}
fn terminal(t: &Value) -> bool {
  matches!(field(t, "status"), "done" | "failed" | "cancelled")
}
pub(crate) fn check_binding(snap: &ManagerSnapshot, uid: &str, target: bool) -> Result<(), String> {
  if target
    && !snap
      .accounts
      .iter()
      .any(|a| a.provider_id.is_muse() && a.uuid == uid)
  {
    return Err("请选择有效的 Muse 账号".into());
  }
  if snap.cue_direct_chats.iter().any(|c| {
    c.account_uuid == uid
      && c.provider_id.as_ref().is_some_and(|p| p.is_muse())
      && scheduler::busy_chat(c)
  }) {
    return Err("账号有未完成任务或待审批消息，请稍后换绑".into());
  }
  Ok(())
}
// Serialize binding changes with dispatch until the manager has reserved the conversation.
pub(crate) static STAFF: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub fn employee(root: &Path, key: &str) -> Out {
  let rows = crate::employees::handle(root, "employee_list", json!({}))?;
  let rows = rows.as_array().ok_or("无效员工列表")?;
  if let Some(e) = rows.iter().find(|e| e["id"] == key) {
    return Ok(e.clone());
  }
  let mut found = rows.iter().filter(|e| {
    e["name"] == key || field(e, "handle").eq_ignore_ascii_case(key.trim_start_matches('@'))
  });
  let e = found.next().ok_or("未找到员工")?;
  if found.next().is_some() {
    return Err("员工名称有歧义，请使用员工编号".into());
  }
  Ok(e.clone())
}
fn choices(content: &str) -> Value {
  let value = serde_json::from_str::<Value>(content.trim()).unwrap_or_default();
  let mut items = Vec::new();
  if let Some(options) = value["choices"]
    .as_array()
    .or_else(|| value["options"].as_array())
  {
    for option in options.iter().take(400) {
      let label = option
        .as_str()
        .unwrap_or_else(|| field(option, "label"))
        .trim();
      if label.is_empty() {
        return Value::Null;
      }
      items.push(label);
    }
  }
  json!(items)
}
pub fn original_topic(t: &Value, ctx: &[String; 3]) -> Result<(), String> {
  if t["topicId"] != ctx[0] || ctx[2].is_empty() || t["messageId"] != ctx[2] {
    return Err("请切回原话题并核对最新一条回复后再追问".into());
  }
  Ok(())
}
fn resolve(root: &Path, mut task: Value, status: &str, content: Option<&str>) -> Out {
  if task["status"] != "needs_review" || !matches!(status, "done" | "failed") {
    return Err("任务状态已变化，请刷新".into());
  }
  if status == "done"
    && matches!(field(&task, "kind"), "image" | "video")
    && !task["assetIds"].as_array().is_some_and(|a| !a.is_empty())
  {
    return Err("请核对并归档成品后再确认完成".into());
  }
  let previous = task.to_string();
  if let Some(text) = content.map(str::trim) {
    if status != "done" || text.is_empty() || text.chars().count() > 60000
      || !matches!(field(&task, "kind"), "direct" | "employee" | "chat" | "isolated") {
      return Err("只能为待核对的文字任务补录 1 至 60000 字的结果".into());
    }
    task["result"]["content"] = json!(text);
    task["manualResult"] = json!(true);
    task["choices"] = Value::Null;
  }
  task["status"] = json!(status);
  task["reviewedAt"] = json!(now_ms());
  if db(root)?.execute("UPDATE work SET body=?2 WHERE id=?1 AND body=?3",
    params![field(&task, "id"), task.to_string(), previous]).map_err(err)? != 1 {
    return Err("任务状态已变化，请刷新".into());
  }
  Ok(task)
}
pub async fn task_action(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  caller: &str,
  action: &str,
  args: Value,
  files: Option<Vec<crate::protocol_client::DirectUploadAttachment>>,
) -> Out {
  let root = mgr.app_data_dir().await;
  let _guard = STAFF.lock().await;
  let snap = mgr.get_snapshot().await;
  let mut input = args.clone();
  input["action"] = json!(action);
  let mut info = json!({});
  if action == "task_create" {
    if let Some(existing) = replay(&root, caller, &input)? {
      return Ok(existing);
    }
    let e = employee(&root, field(&args, "employeeId"))?;
    if args.get("revision").is_some() && e["revision"] != args["revision"] {
      return Err("员工档案已变更，请刷新核对".into());
    }
    info = json!({"employeeId":e["id"],"employeeName":e["name"],"accountId":e["accountId"],"kind":"employee","title":args["title"],"autonomous":args["autonomous"]==true});
  } else {
    let id = field(&args, "id");
    let old = get(&root, id)?;
    if caller != "board" && old["caller"] != caller {
      return Err("找不到任务".into());
    }
    let t = refresh(&root, &snap, old)?;
    match action {
      "task_resolve" => {
        let _dispatch = scheduler::GATE.lock().await;
        return resolve(&root, t, field(&args, "status"), args["content"].as_str());
      }
      "task_remove" if terminal(&t) => {
        // Keep a tombstone so an old request id cannot dispatch a second time.
        save(
          &root,
          &json!({"id":id,"caller":t["caller"],"status":"removed"}),
        )?;
        return Ok(json!(true));
      }
      "task_cancel"
        if t["provider"] == "muse"
          && matches!(
            field(&t, "status"),
            "submitted" | "running" | "waiting_approval"
          ) =>
      {
        let uid = field(&t, "accountId");
        if context(&snap, uid)[2] != field(&t, "messageId") {
          return Err("请切回原会话取消任务".into());
        }
        let after = mgr
          .cancel_direct_message(app, "muse", uid, field(&t, "messageId"))
          .await?;
        if refresh(&root, &after, t)?["status"] != "cancelled" {
          return Err("取消结果待核对".into());
        }
        return Ok(json!(true));
      }
      "task_reply" | "task_rerun"
        if terminal(&t)
          && t["provider"] == "muse"
          && matches!(field(&t, "kind"), "employee" | "direct") =>
      {
        if action == "task_reply" {
          if t["status"] != "done" {
            return Err("请先完成原任务".into());
          }
          input["prompt"] = args["message"].clone();
        } else {
          input["prompt"] = t["prompt"].clone()
        }
        for k in ["accountId", "employeeId", "employeeName", "kind", "title"] {
          info[k] = t[k].clone()
        }
        info["parentId"] = json!(id);
        // A successful reply changes the last message. Resolve its retry before checking the topic.
        if let Some(existing) = replay(&root, caller, &input)? {
          return Ok(existing);
        }
        if t["kind"] == "employee" {
          let current = employee(&root, field(&t, "employeeId"))?;
          if current["accountId"] != t["accountId"] {
            info["accountId"] = current["accountId"].clone();
            info["handoff"] = json!(true);
            if action == "task_reply" {
              // Open a fresh topic. Carry only this task's text, never the previous account's session or attachments.
              info["handoffContext"] = json!(handoff_context(&t));
            }
          }
        }
        if action == "task_reply" && info["handoff"] != true {
          original_topic(&t, &context(&snap, field(&t, "accountId")))?;
        }
      }
      _ => return Err("当前任务不支持此操作，请在原会话或创作台处理".into()),
    }
  }
  let uid = field(&info, "accountId");
  if !snap.accounts.iter().any(|a| {
    a.uuid == uid
      && a.provider_id.is_muse()
      && a.auth_state == crate::storage::AuthState::Authenticated
  }) {
    return Err("请先绑定并登录 Muse 账号".into());
  }
  let ctx = context(&snap, uid);
  info["prompt"] = input["prompt"].clone();
  let (t, _) = dispatch(app, mgr, caller, &input, info, Some(ctx), files).await?;
  if t["autonomous"] == true && t["status"] == "submitted" {
    let (app, mgr, id) = (app.clone(), mgr.clone(), field(&t, "id").to_owned());
    tauri::async_runtime::spawn(async move {
      let _ = follow(app, mgr, id).await;
    });
  }
  Ok(t)
}
pub async fn run(app: &AppHandle, mgr: &Arc<SessionManager>, action: &str, args: Value) -> Out {
  let root = mgr.app_data_dir().await;
  if action.starts_with("access_") {
    return crate::agent_access::handle(&root, action, args);
  }
  if action.starts_with("studio_") {
    return crate::studio::handle(app, mgr, "board", action, args).await;
  }
  if action.starts_with("employee_remote_") {
    return crate::employee_remote::run(&root, mgr, action, args).await;
  }
  if action == "employee_commit_remote" { return Err("仅允许内部提交远端档案".into()); }
  if action.starts_with("employee_") {
    let _guard = STAFF.lock().await;
    // Reserve both sides of a binding change against direct and independent dispatch.
    let _dispatch = if matches!(
      action,
      "employee_create" | "employee_swap" | "employee_restore" | "employee_undo" | "employee_delete"
    ) {
      Some(scheduler::GATE.lock().await)
    } else {
      None
    };
    let snap = mgr.get_snapshot().await;
    if !matches!(action, "employee_list" | "employee_snapshots" | "employee_export") {
      crate::employee_remote::available(&root, field(&args,"id"), field(&args,"accountId"))?;
    }
    let action = action.to_owned();
    return tauri::async_runtime::spawn_blocking(move || {
      crate::employees::checked(&root, &action, args, |id, target| {
        crate::employee_remote::available(&root, "", id)?;
        scheduler::check_reservation(&scheduler::reservations(&root)?, id)?;
        check_binding(&snap, id, target)
      })
    })
    .await
    .map_err(|e| e.to_string())?;
  }
  if action.starts_with("asset_") {
    let action = action.to_owned();
    return tauri::async_runtime::spawn_blocking(move || {
      crate::asset_library::handle(&root, &action, args)
    })
    .await
    .map_err(|e| e.to_string())?;
  }
  match action {
    "task_isolated" | "task_isolated_approve" => scheduler::action(app, mgr, &root, action, args).await,
    "task_reservations" => scheduler::reservations(&root),
    "task_schedule" => {
      let _dispatch = scheduler::GATE.lock().await;
      scheduler::configure(&root, &args)
    }
    "task_get" => refresh(
      &root,
      &mgr.get_snapshot().await,
      get(&root, field(&args, "id"))?,
    ),
    "task_list" => {
      let snap = mgr.get_snapshot().await;
      let mut rows = Vec::new();
      for task in list(&root)? {
        rows.push(refresh(&root, &snap, task)?)
      }
      Ok(Value::Array(rows))
    }
    "task_create" | "task_cancel" | "task_reply" | "task_rerun" | "task_remove"
    | "task_resolve" => task_action(app, mgr, "board", action, args, None).await,
    _ => Err("未知工作台操作".into()),
  }
}
#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn stopped_replies_keep_partial_content_and_natural_completion_wins() {
    let task = json!({"kind":"direct", "sendPath":"protocol"});
    for (status, content) in [("cancelled", ""), ("cancelled", "partial"), ("done", "complete")] {
      let message = serde_json::from_value(json!({
        "role":"assistant", "id":"reply", "status":status, "content":content
      })).unwrap();
      assert_eq!(direct_task_status(&task, &message), status);
      assert_eq!(reply(Path::new("."), &message)["content"], content);
    }
  }

  #[test]
  fn local_and_caller_lists_preserve_order_and_exclude_removed_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut expected = Vec::new();
    for i in 0..205 {
      let caller = if i % 2 == 0 { "board" } else { "local-mcp" };
      let (task, _) = claim(root, caller, &json!({}), json!({"sample":i})).unwrap();
      expected.push(task);
    }
    let (mut removed, _) = claim(root, "board", &json!({}), json!({})).unwrap();
    removed["status"] = json!("removed");
    save(root, &removed).unwrap();
    claim(root, "external", &json!({}), json!({})).unwrap();

    assert_eq!(recent_local_tasks(root).unwrap(), expected.iter().rev().take(200).cloned().collect::<Vec<_>>());
    assert_eq!(list_for_caller(root, "board").unwrap(), expected.into_iter().rev()
      .filter(|t| t["caller"] == "board").collect::<Vec<_>>());
    assert!(list_for_caller(root, "unknown").unwrap().is_empty());
  }

  #[test]
  fn existing_task_db_gets_reservation_index_without_changing_results() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (mut isolated, _) = claim(root, "board", &json!({}), json!({"isolated":true})).unwrap();
    isolated["status"] = json!("running");
    save(root, &isolated).unwrap();
    let (mut regular, _) = claim(root, "board", &json!({}), json!({})).unwrap();
    regular["status"] = json!("running");
    save(root, &regular).unwrap();
    db(root).unwrap().execute_batch("DROP INDEX work_active").unwrap();

    let conn = db(root).unwrap();
    let sql = format!("SELECT body FROM work WHERE {RESERVED}");
    let plan: String = conn.query_row(&format!("EXPLAIN QUERY PLAN {sql}"), [], |r| r.get(3)).unwrap();
    assert!(plan.contains("USING INDEX work_active"), "{plan}");
    let tasks = query_tasks(root, &sql, []).unwrap();
    assert_eq!(tasks, vec![isolated]);
    assert_eq!(get(root, field(&regular, "id")).unwrap(), regular);
  }

  #[test]
  fn handoff_only_carries_bounded_task_text() {
    let summary=handoff_context(&json!({"prompt":"原稿","accountId":"private",
      "result":{"content":"中".repeat(900),"media":["private"]}}));
    assert!(summary.contains("原稿"));
    assert_eq!(summary.matches('中').count(),800);
    assert!(!summary.contains("private"));
  }
  #[test]
  fn conflicting_request_aliases_never_claim_a_second_task() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let args = json!({"requestId":"one","prompt":"hello"});
    let (old, _) = claim(root, "board", &args, json!({})).unwrap();
    let mut retry = args.clone();
    retry["request_id"] = json!("two");
    assert!(replay(root, "board", &retry).is_err());
    assert!(claim(root, "board", &retry, json!({})).is_err());
    retry["request_id"] = json!(" one ");
    assert_eq!(replay(root, "board", &retry).unwrap(), Some(old));
    assert_eq!(list(root).unwrap().len(), 1);
  }
  #[test]
  fn repeated_requests_use_one_row_and_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let args = json!({"prompt":"hello","request_id":"job-1"});
    let (mut a, first) = claim(root, "one", &args, json!({})).unwrap();
    assert!(first);
    assert_eq!(
      get(root, field(&a, "id")).unwrap()["status"],
      "needs_review"
    );
    linked(root, &mut a, "msg-1").unwrap();
    assert_eq!(claim(root, "one", &args, json!({})).unwrap(), (a, false));
    assert!(claim(
      root,
      "one",
      &json!({"prompt":"other","request_id":"job-1"}),
      json!({})
    )
    .is_err());
    assert!(claim(root, "two", &args, json!({})).unwrap().1);
    assert_eq!(list(root).unwrap().len(), 2);
  }
  #[test]
  fn followup_only_continues_explicit_text_choices_within_budget() {
    let mut t = json!({"kind":"employee","status":"done","choices":["继续","停止"]});
    assert!(follow_prompt(&t).is_none());
    t["autonomous"] = json!(true);
    assert!(follow_prompt(&t).is_some());
    t["followCount"] = json!(6);
    assert!(follow_prompt(&t).is_none());
    t["followCount"] = json!(1);
    for label in ["同意", "版本一", "发布", "删除", "确认付款"] {
      t["choices"] = json!(["继续", label]);
      assert!(follow_prompt(&t).is_none());
    }
    t["choices"] = json!(["继续"]);
    t["status"] = json!("waiting_approval");
    assert!(follow_prompt(&t).is_none());
  }
  #[test]
  fn follow_up_requires_original_latest_message() {
    let task = json!({"topicId":"a","messageId":"1"});
    for (topic, message, ok) in [("a", "1", true), ("b", "1", false), ("a", "2", false)] {
      assert_eq!(
        original_topic(&task, &[topic.into(), String::new(), message.into()]).is_ok(),
        ok
      );
    }
    assert_eq!(
      choices(r#"{"options":["A",{"label":"B"}]}"#),
      json!(["A", "B"])
    );
  }
  #[test]
  fn review_and_removal_do_not_release_request_id() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let args = json!({"requestId":"r"});
    let (t, _) = claim(root, "board", &args, json!({})).unwrap();
    let mut late = t.clone();
    let mut done = resolve(root, t, "done", None).unwrap();
    assert!(linked(root, &mut late, "late").is_err());
    assert_eq!(get(root, field(&late, "id")).unwrap(), done);
    assert!(resolve(root, done.clone(), "failed", None).is_err());
    done["status"] = json!("removed");
    save(root, &done).unwrap();
    assert!(linked(root, &mut late, "late").is_err());
    assert!(list(root).unwrap().is_empty());
    assert!(claim(root, "board", &args, json!({})).is_err());
  }
  #[test]
  fn concurrent_claim_is_exclusive() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    db(root).unwrap();
    std::thread::scope(|s| {
      let jobs: Vec<_> = (0..8)
        .map(|_| {
          s.spawn(|| {
            claim(root, "local", &json!({"request_id":"same"}), json!({}))
              .unwrap()
              .1
          })
        })
        .collect();
      assert_eq!(
        jobs
          .into_iter()
          .map(|j| j.join().unwrap() as usize)
          .sum::<usize>(),
        1
      )
    });
  }
}
