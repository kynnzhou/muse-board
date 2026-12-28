use super::{db, err, field, Out};
use crate::storage::{CueDirectChatRecord, GroupChatMessage};
use crate::{
  session_manager::ManagerSnapshot,
  storage::{AccountRecord, GroupReplyStatus::*},
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
  collections::{BTreeMap, BTreeSet},
  path::Path,
};

// Hold only until the manager reserves the message, never for the network stream.
pub(crate) static GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[path = "isolated_task.rs"]
mod isolated;
pub(super) use isolated::{action, recover};

pub(super) fn owned_reply<'a>(
  chat: &'a CueDirectChatRecord,
  task: &Value,
) -> Option<&'a GroupChatMessage> {
  // Older direct chats acquired their first topic ID only when archived.
  let topic = field(task, "topicId");
  if chat.account_uuid != field(task, "accountId")
    || chat.provider_id.as_ref().map(|p| p.as_str()).unwrap_or("cue") != field(task, "provider")
    || field(task, "messageId").is_empty()
  {
    return None;
  }
  let mut found = chat
    .messages
    .iter()
    .map(|m| (chat.active_topic_id.as_deref().unwrap_or_default(), m))
    .chain(
      chat
        .archived_topics
        .iter()
        .flat_map(|a| a.messages.iter().map(move |m| (a.id.as_str(), m))),
    )
    .filter(|(_, m)| m.id == field(task, "messageId"));
  let (owner, message) = found.next()?;
  if found.next().is_some()
    || (!topic.is_empty() && topic != owner)
    || message.role != "assistant"
    || message.sender.as_ref().is_some_and(|s| {
      s.uuid != chat.account_uuid || s.provider_id.as_str() != field(task, "provider")
    })
  {
    return None;
  }
  Some(message)
}

#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Mode {
  Now,
  AfterCurrent,
  Paused,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
  paused: bool,
  limit: usize,
  per_account: usize,
  modes: BTreeMap<String, Mode>,
  proxy_failures: BTreeSet<String>,
}

fn read(root: &Path) -> Result<Policy, String> {
  let conn = db(root)?;
  conn
    .execute_batch(
      "CREATE TABLE IF NOT EXISTS task_schedule(id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
    )
    .map_err(err)?;
  let raw: Option<String> = conn
    .query_row("SELECT body FROM task_schedule WHERE id=1", [], |r| {
      r.get(0)
    })
    .optional()
    .map_err(err)?;
  match raw {
    Some(body) => serde_json::from_str(&body).map_err(|e| e.to_string()),
    None => Ok(Policy {
      paused: false,
      limit: 5,
      per_account: 1,
      modes: BTreeMap::new(),
      proxy_failures: BTreeSet::new(),
    }),
  }
}

pub(super) fn configure(root: &Path, args: &Value) -> Out {
  let mut policy = read(root)?;
  let uid = field(args, "accountId");
  match field(args, "setting") {
    "" => return serde_json::to_value(policy).map_err(|e| e.to_string()),
    "paused" => policy.paused = args["value"].as_bool().ok_or("暂停参数无效")?,
    "limit" => {
      policy.limit = args["value"]
        .as_u64()
        .filter(|n| (1..=10).contains(n))
        .ok_or("并发上限应为 1 至 10")? as usize
    }
    "perAccount" => {
      policy.per_account = args["value"]
        .as_u64()
        .filter(|n| (1..=2).contains(n))
        .ok_or("每账号支持 1 至 2 个话题")? as usize
    }
    "mode" if !uid.is_empty() => {
      if args["value"] == "resume" {
        policy.modes.remove(uid);
      } else {
        let mode = serde_json::from_value(args["value"].clone()).map_err(|_| "接管方式无效")?;
        policy.modes.insert(uid.into(), mode);
      }
    }
    "proxy" if !uid.is_empty() => {
      if args["value"].as_bool().ok_or("代理状态无效")? {
        policy.proxy_failures.remove(uid);
      } else {
        policy.proxy_failures.insert(uid.into());
      }
    }
    _ => return Err("无效的调度设置".into()),
  }
  let body = serde_json::to_value(policy).map_err(|e| e.to_string())?;
  db(root)?
    .execute(
      "INSERT OR REPLACE INTO task_schedule(id,body) VALUES(1,?1)",
      [body.to_string()],
    )
    .map_err(err)?;
  Ok(body)
}

pub(crate) fn depleted(account: &AccountRecord) -> bool {
  let Some(q) = &account.quota_detail else {
    return account.quota_percent == Some(0);
  };
  let spent = |used: Option<u8>, text: &str| {
    used == Some(100)
      || ["用尽", "耗尽", "DEPLETED", "剩余 0%", "剩余0%"]
        .iter()
        .any(|v| text.contains(*v))
  };
  let plan = spent(q.plan_used_percent, &q.plan_value);
  let extra = spent(
    q.extra_used_percent,
    q.extra_value.as_deref().unwrap_or_default(),
  );
  let label = q
    .extra_label
    .as_deref()
    .unwrap_or_default()
    .to_ascii_lowercase();
  if ["月", "周", "monthly", "weekly"]
    .iter()
    .any(|v| label.contains(*v))
  {
    return plan || extra;
  }
  plan && (extra || (label.is_empty() && q.extra_value.is_none() && q.extra_used_percent.is_none()))
}

// Independent tasks have no direct-chat placeholder. Count their reservations separately.
pub(crate) fn reservations(root: &Path) -> Out {
  let conn = db(root)?;
  let mut stmt = conn.prepare("SELECT body FROM work WHERE json_extract(body,'$.status') IN ('running','submitted','waiting_approval') AND (json_extract(body,'$.isolated')=1 OR json_extract(body,'$.studioProtocol')=1)").map_err(err)?;
  let bodies = stmt
    .query_map([], |row| row.get::<_, String>(0))
    .map_err(err)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(err)?;
  let mut accounts = BTreeSet::new();
  let mut running = 0;
  for body in bodies {
    let task = super::decode(body)?;
    let t = if task["isolated"] == true {
      recover(root, task)?
    } else {
      crate::studio::refresh(root, task)?
    };
    if matches!(
      field(&t, "status"),
      "running" | "submitted" | "waiting_approval"
    ) {
      accounts.insert(field(&t, "accountId").to_string());
      if t["status"] != "waiting_approval" {
        running += 1;
      }
    }
  }
  Ok(serde_json::json!({"accounts":accounts,"running":running}))
}

pub(super) fn busy_chat(chat: &CueDirectChatRecord) -> bool {
  chat
    .messages
    .iter()
    .chain(chat.archived_topics.iter().flat_map(|t| &t.messages))
    .any(|m| matches!(m.status, Queued | Sending | Streaming | WaitingApproval))
}

pub(super) fn check_reservation(reserved: &Value, uid: &str) -> Result<(), String> {
  if reserved["accounts"]
    .as_array()
    .is_some_and(|ids| ids.iter().any(|id| id == uid))
  {
    return Err("此账号有独立话题或创作任务未结束".into());
  }
  Ok(())
}

pub(crate) fn check(
  root: &Path,
  snap: &ManagerSnapshot,
  uid: &str,
  kind: &str,
  employee: &str,
) -> Result<(), String> {
  crate::employee_remote::available(root, employee, uid)?;
  let policy = read(root)?;
  if policy.paused {
    return Err("工作台已暂停派发".into());
  }
  if policy.modes.contains_key(uid) {
    return Err("账号已暂停或由人工接管".into());
  }
  if policy.proxy_failures.contains(uid) {
    return Err("代理检查失败，请重新检查出口".into());
  }
  let account = snap
    .accounts
    .iter()
    .find(|a| a.provider_id.is_muse() && a.uuid == uid)
    .ok_or("未找到 Muse 账号")?;
  if depleted(account) {
    return Err("额度已用尽，请刷新额度".into());
  }
  if kind == "video"
    && account
      .video_quota_cooldown_until_ms
      .is_some_and(|end| end > crate::storage::now_ms())
  {
    return Err("视频额度冷却中".into());
  }
  let reserved = reservations(root)?;
  check_reservation(&reserved, uid)?;
  let mut running = reserved["running"].as_u64().unwrap_or_default() as usize;
  let separate = kind == "isolated";
  let mut approvals = 0;
  for chat in snap
    .cue_direct_chats
    .iter()
    .filter(|c| c.provider_id.as_ref().is_some_and(|p| p.is_muse()))
  {
    for m in chat
      .messages
      .iter()
      .chain(chat.archived_topics.iter().flat_map(|t| &t.messages))
    {
      if m.role != "assistant" {
        continue;
      }
      if chat.account_uuid == uid
        && matches!(m.status, Queued | Sending | Streaming | WaitingApproval)
      {
        if separate && m.status == WaitingApproval && m.pending_approval.is_some() {
          approvals += 1;
          continue;
        }
        return Err("该账号有未完成任务或待审批话题".into());
      }
      if matches!(m.status, Queued | Sending | Streaming) {
        running += 1;
      }
    }
  }
  if separate && (policy.per_account != 2 || approvals != 1) {
    return Err("需启用双话题且仅有一个待审批任务".into());
  }
  if running >= policy.limit {
    return Err("已达到工作台并发上限".into());
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn policy_survives_reopen_and_invalid_writes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    assert_eq!(configure(root, &json!({})).unwrap()["perAccount"], 1);
    for (setting, value) in [
      ("limit", json!(3)),
      ("perAccount", json!(2)),
      ("paused", json!(true)),
      ("mode", json!("afterCurrent")),
      ("proxy", json!(false)),
    ] {
      configure(
        root,
        &json!({"setting":setting,"value":value,"accountId":"a"}),
      )
      .unwrap();
    }
    for (setting, value) in [
      ("limit", json!(0)),
      ("perAccount", json!(3)),
      ("mode", json!("invalid")),
    ] {
      assert!(configure(
        root,
        &json!({"setting":setting,"value":value,"accountId":"a"})
      )
      .is_err());
    }
    let stored = configure(root, &json!({})).unwrap();
    assert_eq!(
      stored,
      json!({"paused":true,"limit":3,"perAccount":2,"modes":{"a":"afterCurrent"},"proxyFailures":["a"]})
    );
    let resumed = configure(
      root,
      &json!({"setting":"mode","value":"resume","accountId":"a"}),
    )
    .unwrap();
    assert_eq!(resumed["modes"], json!({}));
    assert_eq!(resumed["proxyFailures"], json!(["a"]));
  }

  #[test]
  fn active_and_archived_files_replies_and_approvals_are_disjoint() {
    let mut chat: CueDirectChatRecord = serde_json::from_value(json!({
      "providerId":"muse","accountUuid":"account","activeTopicId":"b",
      "messages":[{"id":"mb","role":"assistant","status":"done","content":"B","media":[{"kind":"image","url":"b"}]}],
      "archivedTopics":[{"id":"a","title":"A","messages":[{"id":"ma","role":"assistant","status":"waiting_approval",
       "pendingApproval":{"provider":"muse","approvalId":"approve-a","summary":"A"}}]}]
    })).unwrap();
    let task = |topic: &str, message: &str| json!({"provider":"muse","accountId":"account","topicId":topic,"messageId":message});
    let b = owned_reply(&chat, &task("b", "mb")).unwrap();
    assert_eq!(b.content, "B");
    assert_eq!(b.media[0].url, "b");
    assert!(b.pending_approval.is_none());
    let a = owned_reply(&chat, &task("a", "ma")).unwrap();
    assert_eq!(
      a.pending_approval.as_ref().unwrap().approval_id,
      "approve-a"
    );
    assert!(a.media.is_empty());
    assert!(busy_chat(&chat));
    chat.archived_topics[0].messages[0].status = Done;
    assert!(!busy_chat(&chat));
    let mut other = task("b", "mb");
    other["accountId"] = json!("other");
    assert!(owned_reply(&chat, &other).is_none());
    chat.messages[0].sender = Some(serde_json::from_value(
      json!({"providerId":"muse","uuid":"other"}),
    ).unwrap());
    assert!(owned_reply(&chat, &task("b", "mb")).is_none());
    assert!(owned_reply(&chat, &task("b", "ma")).is_none());
    chat.messages[0].id = "ma".into();
    assert!(owned_reply(&chat, &task("a", "ma")).is_none());
  }

  #[test]
  fn manual_result_is_bounded_and_a_stale_review_cannot_overwrite_it() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (old, _) = crate::workspace::claim(
      root,
      "board",
      &json!({"requestId":"one"}),
      json!({"kind":"direct"}),
    )
    .unwrap();
    for text in [" ".to_string(), "x".repeat(60001)] {
      assert!(super::super::resolve(root, old.clone(), "done", Some(&text)).is_err());
    }
    let saved = super::super::resolve(root, old.clone(), "done", Some(" recovered ")).unwrap();
    assert_eq!(saved["result"]["content"], "recovered");
    assert!(super::super::resolve(root, old, "failed", None).is_err());
  }
}
