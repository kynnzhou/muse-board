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
    return Ok((decode(saved)?, false));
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
    .prepare("SELECT body FROM work ORDER BY rowid DESC")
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
  if before != t {
    save(root, &t)?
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
  ))
  .await
  {
    Ok(v) => v,
    Err(e) => {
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
pub async fn run(_app: &AppHandle, mgr: &Arc<SessionManager>, action: &str, args: Value) -> Out {
  let root = mgr.app_data_dir().await;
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
