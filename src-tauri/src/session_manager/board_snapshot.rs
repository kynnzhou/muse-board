use super::*;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BoardSnapshot {
  state_version: u64,
  accounts: Vec<AccountRecord>,
  cue_direct_chats: Vec<CueDirectChatRecord>,
  warm_accounts: Vec<AccountKey>,
}

fn pending(message: &GroupChatMessage) -> bool {
  message.role == "assistant" && matches!(message.status,
    GroupReplyStatus::Queued | GroupReplyStatus::Sending | GroupReplyStatus::Streaming | GroupReplyStatus::WaitingApproval)
}

fn current_messages(messages: &[GroupChatMessage]) -> Vec<GroupChatMessage> {
  let last_reply = messages.iter().rposition(|message| message.role == "assistant");
  let mut keep = vec![false; messages.len()];
  let mut user = None;
  for (index, message) in messages.iter().enumerate() {
    if message.role == "user" { user = Some(index); }
    if pending(message) || Some(index) == last_reply {
      keep[index] = true;
      if let Some(index) = user { keep[index] = true; }
    }
  }
  // Dispatch compares the last ID, even when the last row is a user message.
  if let Some(last) = keep.last_mut() { *last = true; }
  messages.iter().zip(keep).filter_map(|(message, keep)| keep.then(|| message.clone())).collect()
}

fn compact_chat(chat: &CueDirectChatRecord) -> CueDirectChatRecord {
  CueDirectChatRecord {
    provider_id: chat.provider_id.clone(),
    account_uuid: chat.account_uuid.clone(),
    thread_url: chat.thread_url.clone(),
    last_remote_event_id: chat.last_remote_event_id.clone(),
    active_topic_id: chat.active_topic_id.clone(),
    active_topic_title: chat.active_topic_title.clone(),
    messages: current_messages(&chat.messages),
    archived_topics: chat.archived_topics.iter().filter_map(|topic| {
      let messages: Vec<_> = topic.messages.iter().filter(|message| pending(message)).cloned().collect();
      if messages.is_empty() { return None; }
      Some(DirectChatTopic {
        id: topic.id.clone(), title: topic.title.clone(), thread_url: topic.thread_url.clone(),
        last_remote_event_id: topic.last_remote_event_id.clone(), updated_at_ms: topic.updated_at_ms, messages,
      })
    }).collect(),
  }
}

impl SessionManager {
  pub(crate) fn board_snapshot_from_locked(locked: &InnerState) -> BoardSnapshot {
    BoardSnapshot {
      // Full and compact reads share ordering, so stale poll replies stay stale.
      state_version: Self::next_snapshot_version(),
      accounts: locked.store.accounts.iter().filter(|account| account.provider_id.is_muse()).cloned().collect(),
      cue_direct_chats: locked.store.cue_direct_chats.iter()
        .filter(|chat| chat.provider_id.as_ref().is_some_and(ProviderId::is_muse)).map(compact_chat).collect(),
      #[cfg(desktop)]
      warm_accounts: locked.warm_pool.values().filter(|entry| entry.paint_ready && entry.account_key.provider_id.is_muse())
        .map(|entry| entry.account_key.clone()).collect(),
      #[cfg(not(desktop))]
      warm_accounts: Vec::new(),
    }
  }

  pub(crate) async fn get_board_snapshot(&self) -> BoardSnapshot {
    let locked = self.inner.lock().await;
    Self::board_snapshot_from_locked(&locked)
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn compact_reads_keep_dispatch_context_prompts_and_all_pending_approvals() {
    let mut chat: CueDirectChatRecord = serde_json::from_value(json!({
      "providerId":"muse","accountUuid":"synthetic","activeTopicId":"current","threadUrl":"muse://current",
      "messages":[
        {"id":"old-user","role":"user","content":"old prompt"},
        {"id":"old","role":"assistant","status":"done"},
        {"id":"prompt","role":"user","content":"pending prompt"},
        {"id":"review","role":"assistant","status":"waiting_approval","pendingApproval":{"provider":"muse","approvalId":"approval","summary":"check","options":[]}},
        {"id":"running","role":"assistant","status":"streaming","content":"partial"},
        {"id":"done","role":"assistant","status":"done","content":"result"},
        {"id":"last-user","role":"user","content":"new prompt"}
      ],
      "archivedTopics":[
        {"id":"closed","title":"closed","messages":[{"id":"closed","role":"assistant","status":"done"}]},
        {"id":"archived","title":"archived","messages":[{"id":"queued","role":"assistant","status":"queued"},{"id":"approval","role":"assistant","status":"waiting_approval"}]}
      ]
    })).unwrap();
    let original = chat.clone();
    let compact = compact_chat(&chat);
    assert_eq!(compact.messages.iter().map(|message| message.id.as_str()).collect::<Vec<_>>(),
      ["prompt","review","running","done","last-user"]);
    assert_eq!(compact.messages[1].pending_approval, chat.messages[3].pending_approval);
    assert_eq!(compact.archived_topics.len(), 1);
    assert_eq!(compact.archived_topics[0], chat.archived_topics[1]);
    assert_eq!(chat, original);
    chat.messages.clear();
    assert!(compact_chat(&chat).messages.is_empty());
  }

  #[test]
  fn compact_current_messages_preserve_the_selected_reply_and_nearest_user() {
    fn selected(messages: &[GroupChatMessage]) -> Option<(&str, Option<&str>)> {
      let replies: Vec<_> = messages.iter().enumerate().filter(|(_, message)| message.role == "assistant").collect();
      let (index, reply) = replies.iter().find(|(_, message)| pending(message) && message.status != GroupReplyStatus::WaitingApproval)
        .or_else(|| replies.iter().find(|(_, message)| message.status == GroupReplyStatus::WaitingApproval))
        .or_else(|| replies.last())?;
      Some((reply.id.as_str(), messages[..*index].iter().rev().find(|message| message.role == "user").map(|message| message.content.as_str())))
    }
    let statuses = ["done", "error", "needs_auth", "queued", "sending", "streaming", "waiting_approval"];
    let mut seed = 12345_u32;
    for length in 0..160 {
      let messages: Vec<GroupChatMessage> = (0..length).map(|index| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        serde_json::from_value(json!({"id":format!("msg-{index}"),"role":if seed % 3 == 0 { "user" } else { "assistant" },
          "content":format!("prompt-{index}"),"status":statuses[(seed as usize / 3) % statuses.len()]})).unwrap()
      }).collect();
      let compact = current_messages(&messages);
      assert_eq!(selected(&compact), selected(&messages));
      assert_eq!(compact.last().map(|message| &message.id), messages.last().map(|message| &message.id));
      assert_eq!(compact.iter().filter(|message| pending(message)).collect::<Vec<_>>(), messages.iter().filter(|message| pending(message)).collect::<Vec<_>>());
    }
  }
}
