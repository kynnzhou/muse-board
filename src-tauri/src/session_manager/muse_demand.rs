//! Task-driven desktop lifecycle. Discovery is separate from approval execution.
use super::*;

pub(super) const DEMAND_SETTLE_MS: u64 = 180_000;
const DISCOVERY_IDLE_MS: u64 = 180_000;
const DISCOVERY_ACTIVE_MS: u64 = 30_000;

#[derive(Default)]
pub(super) struct MuseDemand {
  pub wanted: bool,
  pub external_unknown: bool,
  pub pending: bool,
  page_running: bool,
  quiet_since: Option<u64>,
  last_page_sample: u64,
  pub last_local: u64,
  pub next_check: u64,
  checking: bool,
  failures: u8,
  pub unknown: bool,
  last_clear: Option<u64>,
  pub generation: u64,
}

impl MuseDemand {
  pub fn local(&mut self, stamp: u64) {
    if stamp <= self.last_local { return; }
    self.last_local = stamp;
    self.wanted = true;
    self.quiet_since = None;
    self.generation = self.generation.wrapping_add(1);
  }

  fn discovered(&mut self, now: u64, result: Result<bool, String>) {
    self.checking = false;
    self.generation = self.generation.wrapping_add(1);
    match result {
      Ok(pending) => {
        self.unknown = false;
        self.failures = 0;
        self.pending = pending;
        if pending {
          // Never infer completion just because an approval disappeared.
          if !self.wanted { self.page_running = false; }
          self.wanted = true;
          self.external_unknown = true;
          self.quiet_since = None;
          self.last_clear = None;
        } else { self.last_clear = Some(now); }
        self.next_check = now + if self.wanted { DISCOVERY_ACTIVE_MS } else { DISCOVERY_IDLE_MS };
      }
      Err(_) => {
        self.unknown = true;
        self.last_clear = None;
        self.quiet_since = None;
        self.failures = self.failures.saturating_add(1);
        self.next_check = now + match self.failures { 1 => 180_000, 2 => 600_000, _ => 1_800_000 };
      }
    }
  }

  fn page(&mut self, now: u64, sample: &serde_json::Value) {
    let running = sample["running"].as_bool() == Some(true);
    let quiet_ms = sample["quietMs"].as_u64();
    let safe = sample["safe"].as_bool() == Some(true) && quiet_ms.is_some();
    let continuous = self.last_page_sample > 0 && now.saturating_sub(self.last_page_sample) <= 15_000;
    self.last_page_sample = now;
    self.page_running = running;
    if running {
      if !self.wanted { self.external_unknown = true; }
      self.wanted = true;
      self.quiet_since = None;
    } else if safe && !self.pending && !self.unknown {
      if !continuous { self.quiet_since = None; }
      let content_since = now.saturating_sub(quiet_ms.unwrap_or(0));
      let previous = *self.quiet_since.get_or_insert(now);
      self.quiet_since = Some(previous.max(content_since));
      // Official-interconnect work has no verified terminal event yet. Even
      // running -> idle must not clear external_unknown or stop remote work.
    } else { self.quiet_since = None; }
  }

  fn can_sleep(&self, now: u64) -> bool {
    !self.pending && !self.external_unknown && !self.unknown && !self.checking
      && self.last_clear.is_some_and(|t| now.saturating_sub(t) <= DISCOVERY_IDLE_MS + 30_000)
      && self.quiet_since.is_some_and(|t| now.saturating_sub(t) >= DEMAND_SETTLE_MS)
      && now.saturating_sub(self.last_local) >= DEMAND_SETTLE_MS
      && now.saturating_sub(self.last_page_sample) <= 8_000
  }

  pub fn recovery_needed(&self) -> bool {
    self.wanted && (!self.external_unknown || self.pending || self.page_running)
  }

  pub fn status(&self, loaded: bool) -> &'static str {
    if self.pending { "demandApproval" }
    else if self.unknown { "discoveryUnknown" }
    else if self.page_running { "taskRunning" }
    else if self.external_unknown { "completionUnknown" }
    else if self.wanted { "taskSettling" }
    else if loaded { "standbyLoaded" }
    else { "standby" }
  }
}

impl SessionManager {
  pub(super) fn mark_muse_demand_locked(locked: &mut InnerState, key: &AccountKey, stamp: u64) {
    if Self::has_muse_web_approval(locked, key) {
      locked.muse_demand.entry(key.clone()).or_insert_with(|| MuseDemand { unknown: true, ..Default::default() }).local(stamp);
    }
  }

  pub(super) fn muse_has_demand(locked: &InnerState, key: &AccountKey) -> bool {
    locked.muse_demand.get(key).is_some_and(|d| d.wanted)
  }

  fn muse_local_work(&self, locked: &InnerState, key: &AccountKey) -> bool {
    let active = |s| matches!(s, GroupReplyStatus::Queued | GroupReplyStatus::Sending
      | GroupReplyStatus::Streaming | GroupReplyStatus::WaitingApproval);
    locked.in_flight_group_members.get(key).copied().unwrap_or(0) > 0
      || self.in_flight_protocol_muse.lock().map_or(true, |m| m.contains_key(key))
      || locked.store.group_chats.iter().any(|g| g.messages.iter().any(|m|
        m.sender.as_ref().is_some_and(|k| base_account_key(k) == *key) && active(m.status)))
      || locked.store.cue_direct_chats.iter().any(|c|
        c.provider_id.as_ref().is_some_and(ProviderId::is_muse) && c.account_uuid == key.uuid
        && c.messages.iter().chain(c.archived_topics.iter().flat_map(|t| t.messages.iter()))
          .any(|m| active(m.status)))
  }

  // No page creation, decisions, synthetic wake or messages in this loop.
  pub(super) fn start_muse_demand_discovery(self: &Arc<Self>, app: AppHandle) {
    let manager = Arc::clone(self);
    tauri::async_runtime::spawn(async move {
      let permits = Arc::new(tokio::sync::Semaphore::new(2));
      loop {
        let candidate = {
          let mut locked = manager.inner.lock().await;
          let now = now_ms();
          let keys: Vec<_> = locked.store.accounts.iter().filter(|a| a.provider_id.is_muse()
            && a.auth_state == AuthState::Authenticated && a.muse_auto_approval.enabled())
            .map(|a| AccountKey { provider_id: a.provider_id.clone(), uuid: a.uuid.clone() }).collect();
          locked.muse_demand.retain(|k, _| keys.contains(k));
          for (i, key) in keys.iter().enumerate() {
            locked.muse_demand.entry(key.clone()).or_insert_with(|| MuseDemand {
              unknown: true, next_check: now + i as u64 * 5_000, ..Default::default()
            });
          }
          if locked.modal_active || !locked.conflicts.is_empty() { None }
          else {
            let key = keys.into_iter().filter(|k| !locked.store.pending_cleanup.contains(k))
              .filter(|k| locked.muse_demand.get(k).is_some_and(|d| !d.checking && now >= d.next_check))
              .min_by_key(|k| locked.muse_demand[k].next_check);
            key.and_then(|key| {
              let permit = Arc::clone(&permits).try_acquire_owned().ok()?;
              let account = locked.store.accounts.iter().find(|a| a.uuid == key.uuid && a.provider_id == key.provider_id)?;
              let proxy = match Self::resolve_account_effective_proxy(&locked.store, account) {
                Ok(proxy) => proxy,
                Err(error) => {
                  // A broken proxy on one account must not starve other due accounts.
                  locked.muse_demand.get_mut(&key)?.discovered(now, Err(error));
                  return None;
                }
              };
              let demand = locked.muse_demand.get_mut(&key)?;
              demand.checking = true;
              Some((key, proxy, permit))
            })
          }
        };
        if let Some((key, proxy, permit)) = candidate {
          let mgr = Arc::clone(&manager);
          let handle = app.clone();
          tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let result = tokio::time::timeout(std::time::Duration::from_secs(25), async {
              #[allow(unused_mut)]
              let mut cookies = mgr.read_protocol_cookie_header_no_spawn(&handle, &key).await?;
              // A cold Windows profile cannot refresh its in-memory cookie view
              // without creating WebView2. Reuse its last known cookie for this
              // same authenticated account only. The server still checks expiry.
              #[cfg(windows)]
              if cookies.trim().is_empty() {
                cookies = mgr.windows_protocol_cookie_cache.lock().ok()
                  .and_then(|cache| cache.get(&key).map(|(header, _)| header.clone())).unwrap_or_default();
              }
              crate::protocol_muse::discover_pending_approvals(proxy.as_ref(), &cookies).await
            }).await.unwrap_or_else(|_| Err("muse_discovery_timeout".into()));
            let mut locked = mgr.inner.lock().await;
            // Recheck policy and identity after every network wait.
            let valid = locked.store.accounts.iter().any(|a| a.provider_id == key.provider_id && a.uuid == key.uuid
              && a.auth_state == AuthState::Authenticated && a.muse_auto_approval.enabled())
              && !locked.store.pending_cleanup.contains(&key);
            if valid {
              if let Some(demand) = locked.muse_demand.get_mut(&key) {
                // A local task may start while discovery is in flight. An old
                // empty result can update connectivity but never clear that task.
                demand.discovered(now_ms(), result);
                if demand.wanted { mgr.muse_demand_notify.notify_one(); }
              }
            }
          });
        }
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
      }
    });
  }

  // Invoked by the existing native review loop. Each callback is read-only.
  pub(super) async fn update_muse_demand(&self, app: &AppHandle) {
    let pages = {
      let mut locked = self.inner.lock().await;
      let now = now_ms();
      let keys: Vec<_> = locked.store.accounts.iter().filter(|a| a.provider_id.is_muse()
        && a.auth_state == AuthState::Authenticated && a.muse_auto_approval.enabled())
        .map(|a| AccountKey { provider_id: a.provider_id.clone(), uuid: a.uuid.clone() }).collect();
      for key in &keys {
        let stamp = locked.recent_muse_activity_ms.get(key).copied().unwrap_or(0);
        let busy = self.muse_local_work(&locked, key);
        let demand = locked.muse_demand.entry(key.clone()).or_insert_with(|| MuseDemand { unknown: true, ..Default::default() });
        if stamp > 0 { demand.local(stamp); }
        if busy { demand.local(now); }
      }
      Self::apply_desktop_layout_locked(app, &locked);
      keys.into_iter().filter_map(|key| locked.warm_pool.get(&key).filter(|e| e.paint_ready)
        .map(|e| (key.clone(), e.webview_label.clone(), e.view_instance_id, locked.muse_demand[&key].generation)))
        .collect::<Vec<_>>()
    };
    let samples = futures_util::future::join_all(pages.into_iter().map(|(key, label, view, generation)| async move {
      let sample = if let Some(wv) = app.get_webview(&label) {
        Self::eval_json_callback(&wv, "JSON.stringify(window.__museBoardReview?.sleepSample?.() ?? null)").await
      } else { None };
      (key, label, view, generation, sample)
    })).await;
    for (key, label, view, generation, sample) in samples {
      let mut locked = self.inner.lock().await;
      if !locked.warm_pool.get(&key).is_some_and(|e| e.view_instance_id == view) { continue; }
      let local_busy = self.muse_local_work(&locked, &key);
      let background = Self::review_in_background(&locked, &key);
      let native_safe = background && !locked.modal_active && locked.conflicts.is_empty()
        && !locked.pending_open_urls.contains_key(&key)
        && !locked.store.pending_cleanup.contains(&key)
        && locked.warm_pool.get(&key).is_some_and(|e| e.popup_label.is_none());
      let now = now_ms();
      let Some(demand) = locked.muse_demand.get_mut(&key) else { continue };
      if demand.generation != generation { continue; }
      demand.page(now, sample.as_ref().unwrap_or(&serde_json::Value::Null));
      if local_busy || !native_safe || !demand.can_sleep(now) { continue; }
      // Lock remains held across the decision and removal. All task admission
      // paths use this lock, preventing a new assignment from losing its view.
      demand.wanted = false;
      demand.quiet_since = None;
      demand.generation = demand.generation.wrapping_add(1);
      if let Some(entry) = locked.warm_pool.remove(&key) {
        Self::close_warm_entry(app, entry);
        locked.invalidate_webview_layout_cache(&label);
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  fn sample(safe: bool, running: bool) -> serde_json::Value { serde_json::json!({"safe":safe,"running":running,"quietMs":900000}) }
  fn quiet(d: &mut MuseDemand, from: u64, until: u64) {
    for now in (from..=until).step_by(4_000) { d.page(now, &sample(true, false)); }
  }
  #[test]
  fn dormant_discovery_is_read_only_and_errors_never_mean_empty() {
    let mut d = MuseDemand { unknown:true, ..Default::default() };
    d.discovered(1000, Ok(false));
    assert!(!d.wanted && !d.unknown);
    d.discovered(181000, Err("offline".into()));
    assert!(!d.wanted && d.unknown && !d.can_sleep(900000));
    assert_eq!(d.next_check, 361000);
    d.discovered(361000, Err("offline".into()));
    assert_eq!(d.next_check, 961000);
  }
  #[test]
  fn external_approval_disappearing_does_not_prove_completion() {
    let mut d = MuseDemand::default();
    d.discovered(1000, Ok(true));
    d.discovered(2000, Ok(false));
    quiet(&mut d, 4000, 188000);
    assert!(d.external_unknown && !d.can_sleep(188000));
    d.page(192000, &sample(false, true));
    d.discovered(196000, Ok(false));
    quiet(&mut d, 196000, 376000);
    assert!(d.external_unknown && !d.can_sleep(376000));
  }
  #[test]
  fn local_task_settles_and_new_task_invalidates_release() {
    let mut d = MuseDemand::default();
    d.local(1000); d.discovered(2000, Ok(false));
    quiet(&mut d, 4000, 184000);
    assert!(d.can_sleep(184000));
    let generation = d.generation;
    d.local(184000);
    assert_ne!(generation, d.generation);
    assert!(!d.can_sleep(184000));
  }
  #[test]
  fn fresh_stream_output_and_stale_discovery_prevent_sleep() {
    let mut d = MuseDemand::default(); d.local(1000); d.discovered(2000, Ok(false));
    quiet(&mut d, 4000, 180000);
    d.page(184000, &serde_json::json!({"safe":true,"running":false,"quietMs":1}));
    assert!(!d.can_sleep(184000));
    quiet(&mut d, 188000, 400000);
    assert!(!d.can_sleep(400000)); // the last successful discovery is too old
    d.discovered(400000, Ok(false));
    assert!(d.can_sleep(400000));
    d.checking = true;
    assert!(!d.can_sleep(400000));
  }

  #[tokio::test]
  async fn native_admission_wakes_only_the_requested_account_and_preserves_selection() {
    let dir = tempfile::tempdir().unwrap();
    let manager = SessionManager::new(dir.path().to_path_buf());
    let mut locked = manager.inner.lock().await;
    let mut accounts = Vec::new();
    for i in 0..4 {
      let mut a = serde_json::from_value::<AccountRecord>(serde_json::json!({"providerId":"muse","uuid":Uuid::new_v4().to_string(),"alias":i.to_string(),"createdAtMs":1})).unwrap();
      a.auth_state = AuthState::Authenticated;
      a.muse_auto_approval.simple = true;
      accounts.push(a);
    }
    let keys: Vec<_> = accounts.iter().map(|a| AccountKey { provider_id:a.provider_id.clone(), uuid:a.uuid.clone() }).collect();
    locked.store.accounts = accounts;
    locked.active_slot = Some(ActiveSessionSlot { account_key:keys[0].clone(), view_instance_id:1, switch_seq:1, committed:true });
    assert!(SessionManager::next_cold_review(&locked).is_none());
    locked.muse_demand.entry(keys[2].clone()).or_default().discovered(1000, Ok(true));
    assert_eq!(SessionManager::next_cold_review(&locked).unwrap().uuid, keys[2].uuid);
    assert_eq!(locked.active_slot.as_ref().unwrap().account_key, keys[0]);
    assert!(!SessionManager::muse_has_demand(&locked, &keys[1]));
    locked.store.accounts[2].muse_auto_approval.simple = false;
    assert!(SessionManager::next_cold_review(&locked).is_none());
    SessionManager::mark_muse_demand_locked(&mut locked, &keys[1], 2000);
    assert_eq!(SessionManager::next_cold_review(&locked).unwrap().uuid, keys[1].uuid);
  }

  #[test]
  fn missing_samples_running_work_and_protected_pages_reset_quiet_grace() {
    for value in [serde_json::Value::Null, sample(false, false), sample(false, true)] {
      let mut d = MuseDemand::default(); d.local(1000); d.discovered(2000, Ok(false));
      quiet(&mut d, 4000, 180000); d.page(184000, &value);
      assert!(!d.can_sleep(184000));
    }
    let mut d = MuseDemand::default(); d.discovered(2000, Ok(false));
    quiet(&mut d, 4000, 100000); quiet(&mut d, 140000, 244000);
    assert!(!d.can_sleep(244000));
  }
}
