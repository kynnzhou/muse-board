//! An opt-in second text request while the direct conversation awaits approval.
//! Never switch the direct chat or inherit its history. Only the protocol is shared with Studio.
use super::{db, err, field, Out, GATE};
use crate::{
  asset_library::{self, ArchiveSource},
  protocol_muse::{self, MuseStudioMediaItem, MuseStudioOutcome, MuseStudioSendParams},
  providers::ProviderId,
  session_manager::{ManagerSnapshot, SessionManager},
  storage::{AccountKey, AuthState, GroupReplyStatus},
  workspace,
};
use serde_json::{json, Value};
use std::{
  io::Write,
  path::Path,
  sync::{Arc, LazyLock},
};
use tauri::AppHandle;
use uuid::Uuid;

static INSTANCE: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());
const MAX_FILE: usize = 50 * 1024 * 1024;

fn replace(root: &Path, old: &Value, next: Value) -> Out {
  if db(root)?
    .execute(
      "UPDATE work SET body=?1 WHERE id=?2 AND body=?3",
      rusqlite::params![next.to_string(), field(old, "id"), old.to_string()],
    )
    .map_err(err)?
    != 1
  {
    return Err("话题状态已变化，请刷新".into());
  }
  Ok(next)
}

fn interrupted(root: &Path, old: &Value) -> Out {
  let mut next = old.clone();
  if old["messageId"].is_null() {
    next["status"] = json!("failed");
    next["failureStage"] = json!("before_submit");
    next["result"]["error"] = json!("独立话题未提交，请检查登录、代理和派发状态");
  } else {
    next["status"] = json!("needs_review");
    next["failureStage"] = json!("submitted");
    next["result"]["error"] = json!("提交后中断或会话不匹配，请核对原话题");
  }
  replace(root, old, next)
}

fn execution_failed(root: &Path, job: &Value) -> Out {
  // The send callback may already have persisted the remote node before the error.
  let current = workspace::get(root, field(job, "id"))?;
  if current["run"] == job["run"] && matches!(field(&current, "status"), "running" | "submitted") {
    return interrupted(root, &current);
  }
  Ok(current)
}

pub(crate) fn recover(root: &Path, task: Value) -> Out {
  if matches!(field(&task, "status"), "running" | "submitted") && task["run"] != INSTANCE.as_str() {
    return interrupted(root, &task);
  }
  Ok(task)
}

fn source(snap: &ManagerSnapshot, task: &Value) -> Result<(String, String), String> {
  let chat = snap
    .cue_direct_chats
    .iter()
    .find(|c| {
      c.account_uuid == field(task, "accountId")
        && c.provider_id.as_ref().is_some_and(|p| p.is_muse())
    })
    .ok_or("原话题不存在")?;
  let original = json!({"accountId":task["accountId"],"provider":"muse",
    "topicId":chat.active_topic_id,"messageId":task["sourceMessageId"]});
  let approval = super::owned_reply(chat, &original)
    .filter(|m| {
      m.status == GroupReplyStatus::WaitingApproval
        && chat.messages.last().is_some_and(|last| last.id == m.id)
    })
    .and_then(|m| m.pending_approval.as_ref())
    .ok_or("原审批已变化")?;
  let thread = chat
    .thread_url
    .as_deref()
    .and_then(protocol_muse::parse_muse_session_id_from_thread_url);
  if thread
    .as_ref()
    .zip(approval.conversation_id.as_ref())
    .is_some_and(|(a, b)| a != b)
  {
    return Err("审批会话与原话题不一致".into());
  }
  let sid = approval
    .conversation_id
    .clone()
    .or(thread)
    .filter(|s| !s.trim().is_empty())
    .ok_or("原审批缺少独立会话标识，保持串行")?;
  if approval.provider != "muse" || approval.approval_id.is_empty() {
    return Err("仅支持可核对的 Muse 审批".into());
  }
  Ok((sid, approval.approval_id.clone()))
}

fn archive(root: &Path, t: &Value, index: usize, item: MuseStudioMediaItem) -> Out {
  let bytes = item
    .bytes
    .filter(|b| !b.is_empty() && b.len() <= MAX_FILE)
    .ok_or("附件未下载")?;
  let id = field(t, "id");
  let source = ArchiveSource {
    original_name: item
      .name
      .unwrap_or_else(|| format!("attachment-{}", index + 1)),
    mime_type: item
      .mime_type
      .unwrap_or_else(|| "application/octet-stream".into()),
    provider_id: Some("muse".into()),
    account_uuid: Some(field(t, "accountId").into()),
    source_kind: "direct".into(),
    source_id: id.into(),
    source_message_id: field(t, "messageId").into(),
    cache_file: format!("{id}-{index}"),
    task_id: Some(id.into()),
  };
  let path = root.join(format!("{}.part", Uuid::new_v4().simple()));
  let mut file = std::fs::File::create_new(&path).map_err(|e| e.to_string())?;
  let written = file.write_all(&bytes);
  drop(file);
  let result = written
    .map_err(|e| e.to_string())
    .and_then(|_| asset_library::archive(&root.join("asset_library"), &path, &source));
  let _ = std::fs::remove_file(path);
  let asset = result?;
  Ok(json!({"kind":item.kind,"name":asset.name,"assetId":asset.id,"local_path":asset.path}))
}

fn finish(root: &Path, old: &Value, outcome: MuseStudioOutcome) -> Out {
  let mut t = old.clone();
  t["approval"] = Value::Null;
  let matches = |sid: &str, node: &str| {
    !sid.is_empty()
      && !node.is_empty()
      && old["topicId"] == sid
      && old["messageId"] == node
      && old["sourceSession"] != sid
  };
  match outcome {
    MuseStudioOutcome::Completed {
      session_id,
      request_node_id,
      text,
      media,
    } if matches(&session_id, &request_node_id) => {
      let count = media.len();
      let output: Vec<_> = media
        .into_iter()
        .enumerate()
        .filter_map(|(i, m)| archive(root, old, i, m).ok())
        .collect();
      t["assetIds"] = Value::Array(output.iter().map(|o| o["assetId"].clone()).collect());
      t["result"] = json!({"content":text,"media":output});
      if count != output.len() || (output.is_empty() && text.trim().is_empty()) {
        t["result"]["archiveWarning"] = json!("结果不完整，请核对原话题，勿重复派发");
        t["status"] = json!("needs_review");
      } else {
        t["status"] = json!("done");
      }
    }
    MuseStudioOutcome::NeedsApproval {
      session_id,
      request_node_id,
      approval,
    } if matches(&session_id, &request_node_id)
      && approval.provider == "muse"
      && approval.conversation_id.as_deref() == Some(session_id.as_str())
      && !approval.approval_id.is_empty()
      && approval
        .options
        .iter()
        .any(|o| !o.decision.is_empty() && !o.decision.to_ascii_lowercase().contains("always"))
      && old["sourceApproval"] != approval.approval_id =>
    {
      t["status"] = json!("waiting_approval");
      t["approval"] = json!(approval);
    }
    _ => return interrupted(root, old),
  }
  replace(root, old, t)
}

async fn execute(
  app: AppHandle,
  mgr: Arc<SessionManager>,
  root: &Path,
  task: &Value,
  choice: Option<String>,
) -> Out {
  let key = AccountKey {
    provider_id: ProviderId::muse(),
    uuid: field(task, "accountId").into(),
  };
  let _turn = mgr.lock_muse_turn(&key).await;
  let proxy = {
    let locked = mgr.inner.lock().await;
    let a = locked
      .store
      .accounts
      .iter()
      .find(|a| {
        a.provider_id.is_muse() && a.uuid == key.uuid && a.auth_state == AuthState::Authenticated
      })
      .ok_or("账号未登录")?;
    SessionManager::resolve_account_effective_proxy(&locked.store, a)?
  };
  let cookie = mgr.read_protocol_cookie_header_for_key(&app, &key).await?;
  let id = field(task, "id");
  let outcome = if let Some(decision) = choice {
    // The account may have changed hands while waiting for the shared channel.
    ensure_approval_allowed(root, &key.uuid)?;
    let a = &task["approval"];
    protocol_muse::resolve_studio_muse_approval_and_resume(
      proxy.as_ref(),
      &cookie,
      field(task, "topicId"),
      field(task, "messageId"),
      field(a, "approvalId"),
      &decision,
      a["messageRevision"].as_i64(),
      None,
      900,
      false,
      MAX_FILE,
      None,
      None,
    )
    .await
  } else {
    let params = MuseStudioSendParams {
      account_uuid: key.uuid,
      proxy_url: proxy,
      cookie_header: cookie,
      session_id: None,
      session_title: format!("Board {id}"),
      request_node_id: Uuid::new_v4().to_string(),
      prompt: field(task, "prompt").into(),
      attachments: vec![],
      hard_timeout_secs: 900,
      allow_thumbnail_fallback: false,
      max_media_bytes: MAX_FILE,
      auto_approve: false,
      expected_media_kind: None,
    };
    let manager = &mgr;
    protocol_muse::send_studio_muse_request(params, None, |sid, node| async move {
      let _guard = GATE.lock().await;
      let snap = manager.get_snapshot().await;
      let (session, approval) = source(&snap, task)?;
      let uid = field(task, "accountId");
      crate::employee_remote::available(root, "", uid)?;
      let policy = super::read(root)?;
      if sid.is_empty()
        || node.is_empty()
        || sid == session
        || task["sourceSession"] != session
        || task["sourceApproval"] != approval
        || policy.paused
        || policy.per_account != 2
        || policy.modes.contains_key(uid)
        || policy.proxy_failures.contains(uid)
      {
        return Err("调度或原话题已变化".into());
      }
      let mut next = task.clone();
      next["topicId"] = json!(sid);
      next["messageId"] = json!(node);
      next["status"] = json!("submitted");
      replace(root, task, next).map(|_| ())
    })
    .await
  };
  let current = workspace::get(root, id)?;
  if !matches!(field(&current, "status"), "running" | "submitted") {
    return Ok(current);
  }
  finish(root, &current, outcome)
}

fn ensure_approval_allowed(root: &Path, uid: &str) -> Result<(), String> {
  crate::employee_remote::available(root, "", uid)?;
  let policy = super::read(root)?;
  if matches!(
    policy.modes.get(uid),
    Some(super::Mode::Now | super::Mode::Paused)
  ) || policy.proxy_failures.contains(uid)
  {
    return Err("请先恢复账号派发并核对代理".into());
  }
  Ok(())
}

pub(crate) async fn action(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  root: &Path,
  action: &str,
  args: Value,
) -> Out {
  let _guard = GATE.lock().await;
  let (task, choice) = if action == "task_isolated" {
    if let Some(old) = workspace::replay(root, "board", &args)? {
      return Ok(old);
    }
    let prompt = field(&args, "prompt").trim();
    let uid = field(&args, "accountId");
    if field(&args, "requestId").is_empty() || prompt.is_empty() || prompt.chars().count() > 60000 {
      return Err("请核对请求编号和任务内容".into());
    }
    let snap = mgr.get_snapshot().await;
    super::check(root, &snap, uid, "isolated", "")?;
    let (session, approval) = source(&snap, &args)?;
    let info = json!({"kind":"isolated","isolated":true,"sendPath":"protocol","provider":"muse","accountId":uid,"prompt":prompt,
      "sourceMessageId":args["sourceMessageId"],"sourceSession":session,"sourceApproval":approval});
    let (old, fresh) = workspace::claim(root, "board", &args, info)?;
    if !fresh {
      return Ok(old);
    }
    (old, None)
  } else {
    let t = workspace::get(root, field(&args, "id"))?;
    let a = &t["approval"];
    let uid = field(&t, "accountId");
    ensure_approval_allowed(root, uid)?;
    let decision = field(&args, "decision");
    if t["isolated"] != true
      || t["caller"] != "board"
      || t["status"] != "waiting_approval"
      || a["approvalId"] != args["approvalId"]
      || decision.is_empty()
      || decision.to_ascii_lowercase().contains("always")
      || !a["options"]
        .as_array()
        .is_some_and(|opts| opts.iter().any(|o| o["decision"] == decision))
    {
      return Err("审批选项或话题已变化".into());
    }
    (t, Some(decision.to_owned()))
  };
  let mut next = task.clone();
  next["status"] = json!("running");
  next["run"] = json!(INSTANCE.as_str());
  let current = replace(root, &task, next)?;
  let (app, mgr, root, job) = (app.clone(), mgr.clone(), root.to_owned(), current.clone());
  tauri::async_runtime::spawn(async move {
    if Box::pin(execute(app.clone(), mgr.clone(), &root, &job, choice))
      .await
      .is_err()
    {
      let _ = execution_failed(&root, &job);
    }
    mgr.notify_workspace_result(&app, field(&job, "id")).await;
  });
  Ok(current)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn job(root: &Path, node: Option<&str>) -> Value {
    let (mut t,_) = workspace::claim(root,"board",&json!({}),json!({"isolated":true,"sourceSession":"A","sourceApproval":"approval-a","accountId":"owner","topicId":"B","messageId":node})).unwrap();
    t["status"] = json!(if node.is_some() {
      "submitted"
    } else {
      "running"
    });
    workspace::save(root, &t).unwrap();
    t
  }

  #[test]
  fn execution_error_uses_latest_checkpoint_and_preserves_terminal_state() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let initial = job(root, None);
    let mut submitted = initial.clone();
    submitted["status"] = json!("submitted");
    submitted["messageId"] = json!("node");
    workspace::save(root, &submitted).unwrap();
    let mut reviewed = execution_failed(root, &initial).unwrap();
    assert_eq!(reviewed["status"], "needs_review");
    assert_eq!(reviewed["messageId"], "node");
    reviewed["status"] = json!("done");
    workspace::save(root, &reviewed).unwrap();
    assert_eq!(execution_failed(root, &initial).unwrap(), reviewed);
  }

  #[test]
  fn approval_reserves_only_its_owner_without_using_a_slot() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut t = job(root, Some("node"));
    t["status"] = json!("waiting_approval");
    workspace::save(root, &t).unwrap();
    let reserved = super::super::reservations(root).unwrap();
    assert_eq!(reserved["running"], 0);
    assert!(super::super::check_reservation(&reserved, "owner").is_err());
    assert!(super::super::check_reservation(&reserved, "other").is_ok());
  }

  #[test]
  fn restart_distinguishes_before_and_after_submission_without_replay() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let before = recover(root, job(root, None)).unwrap();
    assert_eq!(before["failureStage"], "before_submit");
    assert_eq!(before["status"], "failed");
    let after = recover(root, job(root, Some("node"))).unwrap();
    assert_eq!(after["status"], "needs_review");
    assert_eq!(recover(root, after.clone()).unwrap(), after);
    assert_eq!(workspace::list(root).unwrap().len(), 2);
  }

  #[test]
  fn only_the_independent_session_and_node_can_attach_a_result() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (sid, node) in [("A", "node"), ("B", "other"), ("B", "node")] {
      let t = job(root, Some("node"));
      let result = finish(
        root,
        &t,
        MuseStudioOutcome::Completed {
          session_id: sid.into(),
          request_node_id: node.into(),
          text: "B".into(),
          media: vec![MuseStudioMediaItem {
            kind: "file".into(),
            name: Some("reply.txt".into()),
            mime_type: Some("text/plain".into()),
            bytes: Some(b"B".to_vec()),
            remote_url: None,
            remote_path: None,
            download_error: None,
          }],
        },
      )
      .unwrap();
      if sid == "B" && node == "node" {
        assert_eq!(result["status"], "done");
        assert_eq!(
          std::fs::read_to_string(result["result"]["media"][0]["local_path"].as_str().unwrap())
            .unwrap(),
          "B"
        );
      } else {
        assert_eq!(result["status"], "needs_review");
        assert!(result["result"]["content"].is_null());
        assert!(result["assetIds"].is_null());
      }
    }
  }

  #[test]
  fn foreign_or_unbound_approval_is_never_presented_as_the_new_topic() {
    let dir = tempfile::tempdir().unwrap();
    for (session, approval, ok) in [
      ("A", "approval-b", false),
      ("B", "approval-a", false),
      ("", "approval-b", false),
      ("B", "approval-b", true),
    ] {
      let t = job(dir.path(), Some("node"));
      let outcome = MuseStudioOutcome::NeedsApproval {
        session_id: "B".into(),
        request_node_id: "node".into(),
        approval: serde_json::from_value(
          json!({"provider":"muse","summary":"review","approvalId":approval,"conversationId":session,"options":[{"label":"一次","decision":"once"}]}),
        )
        .unwrap(),
      };
      let saved = finish(dir.path(), &t, outcome).unwrap();
      assert_eq!(saved["status"] == "waiting_approval", ok);
      assert_eq!(saved["approval"].is_object(), ok);
    }
  }
}
