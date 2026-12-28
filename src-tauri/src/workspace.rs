use crate::{
  session_manager::{ManagerSnapshot, SessionManager},
  storage::{now_ms, GroupChatMessage},
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tauri::AppHandle;
use uuid::Uuid;

type Out = Result<Value, String>;
fn err(e: rusqlite::Error) -> String {
  format!("任务库操作失败: {e}")
}
fn db(root: &Path) -> Result<Connection, String> {
  let db = Connection::open(root.join("board-work.sqlite3")).map_err(err)?;
  db.execute_batch("CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY,caller TEXT NOT NULL,request TEXT,signature TEXT,body TEXT NOT NULL,UNIQUE(caller,request));").map_err(err)?;
  Ok(db)
}
pub fn field<'a>(v: &'a Value, k: &str) -> &'a str {
  v[k].as_str().unwrap_or("")
}
fn decode(s: String) -> Out {
  serde_json::from_str(&s).map_err(|e| e.to_string())
}
// Claim before sending. Interrupted requests stay visible and must not be replayed.
pub fn claim(
  root: &Path,
  caller: &str,
  args: &Value,
  mut body: Value,
) -> Result<(Value, bool), String> {
  use sha2::{Digest, Sha256};
  let request = args
    .get("request_id")
    .or_else(|| args.get("requestId"))
    .map(|v| v.as_str().unwrap_or("").trim());
  if request.is_some_and(|r| r.is_empty() || r.len() > 160) {
    return Err("无效的请求编号".into());
  }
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
  let conn = db(root)?;
  let mut q = conn
    .prepare(
      "SELECT body FROM work WHERE json_extract(body,'$.status')!='removed' ORDER BY rowid DESC",
    )
    .map_err(err)?;
  let rows = q.query_map([], |r| r.get(0)).map_err(err)?;
  rows.map(|s| decode(s.map_err(err)?)).collect()
}
fn find_reply<'a>(snap: &'a ManagerSnapshot, t: &Value) -> Option<&'a GroupChatMessage> {
  let chat = snap.cue_direct_chats.iter().find(|c| {
    c.account_uuid == field(t, "accountId")
      && c.provider_id.as_ref().map(|p| p.as_str()).unwrap_or("cue") == field(t, "provider")
  })?;
  chat
    .messages
    .iter()
    .chain(chat.archived_topics.iter().flat_map(|a| a.messages.iter()))
    .find(|m| m.id == field(t, "messageId") && m.role != "user")
}
fn reply(root: &Path, m: &GroupChatMessage) -> Value {
  let media:Vec<_>=m.media.iter().map(|a|{
   let path=a.local_path.as_ref().filter(|n|Path::new(n).file_name().is_some_and(|name|name==n.as_str())).map(|n|root.join("media_cache").join(n)).filter(|p|p.is_file());
   json!({"name":a.name,"kind":a.kind,"local_path":path,"mime_type":a.mime_type,"size_bytes":a.size_bytes})
 }).collect();
  json!({"status":m.status,"content":m.content,"error":m.error,"media":media,"message_id":m.id,"sender_name":m.sender_name,"account_uuid":m.sender.as_ref().map(|s|&s.uuid)})
}
pub fn refresh(root: &Path, snap: &ManagerSnapshot, mut t: Value) -> Out {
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
    if m.task.as_ref().is_some_and(|v| v.submission_unconfirmed) {
      "needs_review"
    } else {
      match field(&t["result"], "status") {
        "done" => "done",
        "waiting_approval" => "waiting_approval",
        "error" | "needs_auth" => "failed",
        _ => "running",
      }
    }
  } else {
    "needs_review"
  };
  t["status"] = json!(status);
  if matches!(field(&t, "kind"), "image" | "video") {
    if let Some(m) = find_reply(snap, &t) {
      crate::studio::finish(root, &mut t, m)?;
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
  t["messageId"] = json!(message);
  t["status"] = json!("submitted");
  save(root, t)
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
  let content = field(args, "prompt");
  if content.trim().is_empty() || content.chars().count() > 60000 {
    return Err("请填写 1 至 60000 字的任务".into());
  }
  let snap = mgr.get_snapshot().await;
  let ctx = expected.unwrap_or_else(|| context(&snap, &uid));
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
      && args["action"] != "task_reply"
      && t["parentId"].is_null(),
  ))
  .await
  {
    Ok(v) => v,
    Err(e) => {
      // The checked send returns errors only before the assistant message is queued.
      t["status"] = json!("failed");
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
fn check_binding(snap: &ManagerSnapshot, uid: &str, target: bool) -> Result<(), String> {
  use crate::storage::GroupReplyStatus::*;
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
      && c
        .messages
        .iter()
        .any(|m| matches!(m.status, Queued | Sending | Streaming | WaitingApproval))
  }) {
    return Err("账号有未完成任务或待审批消息，请稍后换绑".into());
  }
  Ok(())
}
// Serialize binding changes with dispatch until the manager has reserved the conversation.
static STAFF: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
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
fn original_topic(t: &Value, ctx: &[String; 3]) -> Result<(), String> {
  if t["topicId"] != ctx[0] || ctx[2].is_empty() || t["messageId"] != ctx[2] {
    return Err("请切回原话题并核对最新一条回复后再追问".into());
  }
  Ok(())
}
fn resolve(root: &Path, mut task: Value, status: &str) -> Out {
  if task["status"] != "needs_review" || !matches!(status, "done" | "failed") {
    return Err("任务状态已变化，请刷新".into());
  }
  if status == "done"
    && matches!(field(&task, "kind"), "image" | "video")
    && !task["assetIds"].as_array().is_some_and(|a| !a.is_empty())
  {
    return Err("请核对并归档成品后再确认完成".into());
  }
  task["status"] = json!(status);
  task["reviewedAt"] = json!(now_ms());
  save(root, &task)?;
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
    let e = employee(&root, field(&args, "employeeId"))?;
    if args.get("revision").is_some() && e["revision"] != args["revision"] {
      return Err("员工档案已变更，请刷新核对".into());
    }
    info = json!({"employeeId":e["id"],"employeeName":e["name"],"accountId":e["accountId"],"kind":"employee","title":args["title"]});
  } else {
    let id = field(&args, "id");
    let old = get(&root, id)?;
    if caller != "board" && old["caller"] != caller {
      return Err("找不到任务".into());
    }
    let mut t = refresh(&root, &snap, old)?;
    match action {
      "task_resolve" => return resolve(&root, t, field(&args, "status")),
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
        let m = find_reply(&after, &t).ok_or("取消结果待核对")?;
        if m.error.as_deref() != Some("已手动停止生成")
          && !matches!(m.status, crate::storage::GroupReplyStatus::Done)
        {
          return Err("取消结果待核对".into());
        }
        t["status"] = json!("cancelled");
        t["result"] = reply(&root, m);
        save(&root, &t)?;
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
        if let Some(request) = input["requestId"].as_str().or(input["request_id"].as_str()) {
          if db(&root)?
            .query_row(
              "SELECT EXISTS(SELECT 1 FROM work WHERE caller=?1 AND request=?2)",
              params![caller, request.trim()],
              |r| r.get::<_, bool>(0),
            )
            .map_err(err)?
          {
            return claim(&root, caller, &input, json!({})).map(|(t, _)| t);
          }
        }
        if t["kind"] == "employee"
          && employee(&root, field(&t, "employeeId"))?["accountId"] != t["accountId"]
        {
          return Err("员工已换绑，请在新账号重新派工".into());
        }
        if action == "task_reply" {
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
  Ok(t)
}
pub async fn run(app: &AppHandle, mgr: &Arc<SessionManager>, action: &str, args: Value) -> Out {
  let root = mgr.app_data_dir().await;
  if action.starts_with("studio_") {
    return crate::studio::handle(app, mgr, "board", action, args).await;
  }
  if action.starts_with("employee_") {
    let _guard = STAFF.lock().await;
    let snap = mgr.get_snapshot().await;
    let action = action.to_owned();
    return tauri::async_runtime::spawn_blocking(move || {
      crate::employees::checked(&root, &action, args, |id, target| {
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
    let mut done = resolve(root, t, "done").unwrap();
    assert!(resolve(root, done.clone(), "failed").is_err());
    done["status"] = json!("removed");
    save(root, &done).unwrap();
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
