//! Task-driven desktop lifecycle. Discovery is separate from approval execution.
use super::*;

pub(super) const DEMAND_SETTLE_MS: u64 = 180_000;
const DISCOVERY_IDLE_MS: u64 = 180_000;
const DISCOVERY_ACTIVE_MS: u64 = 30_000;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MuseDiscoveryHealth {
  pub error: Option<&'static str>,
  pub checking: bool,
  pub failures: u8,
  pub checked_at_ms: u64,
  pub last_success_at_ms: u64,
  pub next_check_at_ms: u64,
}

#[derive(Default)]
pub(super) struct MuseDemand {
  pub wanted: bool,
  pub external_unknown: bool,
  pub pending: bool,
  page_running: bool,
  page_pending: bool,
  quiet_since: Option<u64>,
  last_page_sample: u64,
  pub last_local: u64,
  pub next_check: u64,
  checking: bool,
  failures: u8,
  last_error: Option<&'static str>,
  checked_at: u64,
  last_success: u64,
  pub unknown: bool,
  last_clear: Option<u64>,
  pub generation: u64,
  pub recovery_epoch: u64,
  pending_ids: HashSet<String>,
  known_local_approvals: HashSet<String>,
  external_approval_ids: HashSet<String>,
  unidentified_external: bool,
  external_page: bool,
}

impl MuseDemand {
  pub fn local(&mut self, stamp: u64) {
    if stamp <= self.last_local { return; }
    self.activity(stamp);
    self.recovery_epoch = self.recovery_epoch.wrapping_add(1);
    // A newly submitted local task must not inherit a previous idle failure's
    // 30-minute delay. This runs once per real assignment, never per page pulse.
    self.next_check = self.next_check.min(stamp);
  }

  fn activity(&mut self, stamp: u64) {
    if stamp <= self.last_local { return; }
    self.last_local = stamp;
    self.wanted = true;
    self.quiet_since = None;
    self.generation = self.generation.wrapping_add(1);
  }

  fn local_busy(&mut self, now: u64) {
    self.wanted = true;
    self.last_local = now;
    self.quiet_since = None;
  }

  fn discovered_report(&mut self, now: u64, result: Result<crate::protocol_muse::MuseApprovalDiscovery, String>) {
    match result {
      Ok(report) => {
        let untracked_external = self.external_unknown && self.external_approval_ids.is_empty()
          && !self.unidentified_external && !self.external_page;
        self.unidentified_external |= report.unidentified;
        self.external_approval_ids.extend(report.ids.iter().filter(|id| !self.known_local_approvals.contains(*id)).cloned());
        self.external_approval_ids.retain(|id| !self.known_local_approvals.contains(id));
        if report.pending && (!self.pending || report.ids.iter().any(|id| !self.pending_ids.contains(id))) {
          self.recovery_epoch = self.recovery_epoch.wrapping_add(1);
        }
        self.pending_ids = report.ids;
        self.discovered(now, Ok(report.pending));
        // Only exact approval IDs from this account's software task records
        // establish ownership. An overlapping external request stays unknown.
        self.external_unknown = untracked_external || self.unidentified_external || self.external_page
          || !self.external_approval_ids.is_empty();
      }
      Err(error) => self.discovered(now, Err(error)),
    }
  }

  fn discovered(&mut self, now: u64, result: Result<bool, String>) {
    self.checking = false;
    self.checked_at = now;
    self.generation = self.generation.wrapping_add(1);
    match result {
      Ok(pending) => {
        self.unknown = false;
        self.failures = 0;
        self.last_error = None;
        self.last_success = now;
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
      Err(error) => {
        self.last_error = Some(crate::protocol_muse::discovery_failure_code(&error));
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
    let page_pending = sample["pending"].as_bool().unwrap_or(self.page_pending);
    if page_pending {
      if !self.page_pending { self.recovery_epoch = self.recovery_epoch.wrapping_add(1); }
      self.wanted = true;
      self.external_unknown = true;
      self.external_page = true;
      self.quiet_since = None;
    }
    self.page_pending = page_pending;
    if running {
      if !self.wanted { self.external_unknown = true; self.external_page = true; }
      self.wanted = true;
      self.quiet_since = None;
    } else if safe && !self.has_pending() && !self.unknown {
      if !continuous { self.quiet_since = None; }
      let content_since = now.saturating_sub(quiet_ms.unwrap_or(0));
      let previous = *self.quiet_since.get_or_insert(now);
      self.quiet_since = Some(previous.max(content_since));
      // Official-interconnect work has no verified terminal event yet. Even
      // running -> idle must not clear external_unknown or stop remote work.
    } else { self.quiet_since = None; }
  }

  fn can_sleep(&self, now: u64) -> bool {
    !self.has_pending() && !self.external_unknown && !self.unknown && !self.checking
      && self.last_clear.is_some_and(|t| now.saturating_sub(t) <= DISCOVERY_IDLE_MS + 30_000)
      && self.quiet_since.is_some_and(|t| now.saturating_sub(t) >= DEMAND_SETTLE_MS)
      && now.saturating_sub(self.last_local) >= DEMAND_SETTLE_MS
      && now.saturating_sub(self.last_page_sample) <= 8_000
  }

  pub fn recovery_needed(&self) -> bool {
    self.wanted && (!self.external_unknown || self.has_pending() || self.page_running)
  }

  pub fn has_pending(&self) -> bool { self.pending || self.page_pending }

  pub fn status(&self, loaded: bool) -> &'static str {
    if self.has_pending() { "demandApproval" }
    else if self.page_running { "taskRunning" }
    else if self.unknown { "discoveryUnknown" }
    else if self.external_unknown { "completionUnknown" }
    else if self.wanted { "taskSettling" }
    else if loaded { "standbyLoaded" }
    else { "standby" }
  }

  pub fn health(&self) -> MuseDiscoveryHealth {
    MuseDiscoveryHealth { error: self.last_error, checking: self.checking, failures: self.failures,
      checked_at_ms: self.checked_at, last_success_at_ms: self.last_success, next_check_at_ms: self.next_check }
  }
}

impl SessionManager {
  // Discovery reads the authenticated account's pending list and never touches
  // webpage input. A shell overlay must not pause it. Conflicts still block it.
  fn next_muse_discovery_key(locked: &InnerState, keys: Vec<AccountKey>, now: u64) -> Option<AccountKey> {
    if !locked.conflicts.is_empty() { return None; }
    keys.into_iter().filter(|k| !locked.store.pending_cleanup.contains(k))
      .filter(|k| locked.muse_demand.get(k).is_some_and(|d| !d.checking && now >= d.next_check))
      .min_by_key(|k| locked.muse_demand[k].next_check)
  }

  fn muse_local_approval_ids(locked: &InnerState, key: &AccountKey) -> HashSet<String> {
    let group = locked.store.group_chats.iter().flat_map(|g| &g.messages)
      .filter(|m| m.role == "assistant" && m.sender.as_ref().is_some_and(|k| base_account_key(k) == *key));
    let direct = locked.store.cue_direct_chats.iter()
      .filter(|c| c.provider_id.as_ref().is_some_and(ProviderId::is_muse) && c.account_uuid == key.uuid)
      .flat_map(|c| c.messages.iter().chain(c.archived_topics.iter().flat_map(|t| t.messages.iter())))
      .filter(|m| m.role == "assistant");
    group.chain(direct).filter_map(|m| m.pending_approval.as_ref())
      .filter(|a| !a.approval_id.trim().is_empty()).map(|a| a.approval_id.clone()).collect()
  }

  pub(super) fn mark_muse_demand_locked(locked: &mut InnerState, key: &AccountKey, stamp: u64) {
    if Self::has_muse_web_approval(locked, key) {
      locked.muse_demand.entry(key.clone()).or_insert_with(|| MuseDemand { unknown: true, ..Default::default() }).local(stamp);
    }
  }

  pub(super) fn muse_has_demand(locked: &InnerState, key: &AccountKey) -> bool {
    locked.muse_demand.get(key).is_some_and(|d| d.wanted)
  }

  // Opening an existing view permits a short connection check. Keep this
  // separate from task demand so selection cannot wake other accounts or
  // retain a fictitious external task after the check expires.
  pub(super) fn muse_review_demand(locked: &InnerState, key: &AccountKey, now: u64) -> (bool, bool) {
    let selected = locked.active_slot.as_ref().is_some_and(|slot| slot.committed
      && &slot.account_key == key && locked.warm_pool.get(key).is_some_and(|entry|
        entry.view_instance_id == slot.view_instance_id && entry.paint_ready
          && now.saturating_sub(entry.last_used_ms) < 90_000));
    (Self::muse_has_demand(locked, key) || selected,
      locked.muse_demand.get(key).is_some_and(|d| d.recovery_needed()) || selected)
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
          {
            let key = Self::next_muse_discovery_key(&locked, keys, now);
            key.and_then(|key| {
              let permit = Arc::clone(&permits).try_acquire_owned().ok()?;
              let account = locked.store.accounts.iter().find(|a| a.uuid == key.uuid && a.provider_id == key.provider_id)?;
              let proxy = match Self::resolve_account_effective_proxy(&locked.store, account) {
                Ok(proxy) => proxy,
                Err(_) => {
                  // A broken proxy on one account must not starve other due accounts.
                  locked.muse_demand.get_mut(&key)?.discovered(now, Err("muse_discovery_proxy".into()));
                  crate::observability::log_account_audit("muse", &key.uuid, "discovery", "error", "stage=proxy");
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
            let started = now_ms();
            let result = async {
              #[allow(unused_mut)]
              let mut cookies = tokio::time::timeout(std::time::Duration::from_secs(15),
                mgr.read_protocol_cookie_header_no_spawn(&handle, &key)).await
                .map_err(|_| "muse_discovery_cookie_timeout".to_string())?
                .map_err(|_| "muse_discovery_cookie_read".to_string())?;
              // A cold Windows profile cannot refresh its in-memory cookie view
              // without creating WebView2. Reuse its last known cookie for this
              // same authenticated account only. The server still checks expiry.
              #[cfg(windows)]
              if cookies.trim().is_empty() {
                cookies = mgr.windows_protocol_cookie_cache.lock().ok()
                  .and_then(|cache| cache.get(&key).map(|(header, _)| header.clone())).unwrap_or_default();
              }
              crate::protocol_muse::discover_pending_approvals(proxy.as_ref(), &cookies, &key.uuid).await
            }.await;
            let mut locked = mgr.inner.lock().await;
            // Recheck policy and identity after every network wait.
            let valid = locked.store.accounts.iter().any(|a| a.provider_id == key.provider_id && a.uuid == key.uuid
              && a.auth_state == AuthState::Authenticated && a.muse_auto_approval.enabled())
              && !locked.store.pending_cleanup.contains(&key);
            if valid {
              let owned = Self::muse_local_approval_ids(&locked, &key);
              if let Some(demand) = locked.muse_demand.get_mut(&key) {
                // A local task may start while discovery is in flight. An old
                // empty result can update connectivity but never clear that task.
                for id in owned { if demand.known_local_approvals.len() < 4096 { demand.known_local_approvals.insert(id); } }
                demand.discovered_report(now_ms(), result);
                crate::observability::log_account_audit("muse", &key.uuid, "discovery",
                  if demand.last_error.is_some() { "error" } else { "ok" },
                  &format!("stage={} elapsed_ms={} failures={} retry_in_ms={}",
                    demand.last_error.unwrap_or("complete"), now_ms().saturating_sub(started),
                    demand.failures, demand.next_check.saturating_sub(now_ms())));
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
        let owned = Self::muse_local_approval_ids(&locked, key);
        let demand = locked.muse_demand.entry(key.clone()).or_insert_with(|| MuseDemand { unknown: true, ..Default::default() });
        if stamp > 0 { demand.activity(stamp); }
        for id in owned { if demand.known_local_approvals.len() < 4096 { demand.known_local_approvals.insert(id); } }
        if busy { demand.local_busy(now); }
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
  #[tokio::test]
  async fn shell_overlays_do_not_pause_read_only_discovery_or_skip_backoff() {
    let dir = tempfile::tempdir().unwrap();
    let manager = SessionManager::new(dir.path().to_path_buf());
    let mut locked = manager.inner.lock().await;
    let key = AccountKey { provider_id: ProviderId::muse(), uuid: Uuid::new_v4().to_string() };
    locked.muse_demand.insert(key.clone(), MuseDemand { next_check: 1000, ..Default::default() });
    locked.modal_active = true;
    assert_eq!(SessionManager::next_muse_discovery_key(&locked, vec![key.clone()], 1000), Some(key.clone()));
    assert_eq!(SessionManager::next_muse_discovery_key(&locked, vec![key.clone()], 999), None);
    locked.muse_demand.get_mut(&key).unwrap().checking = true;
    assert_eq!(SessionManager::next_muse_discovery_key(&locked, vec![key.clone()], 1000), None);
    locked.muse_demand.get_mut(&key).unwrap().checking = false;
    locked.store.pending_cleanup.push(key.clone());
    assert_eq!(SessionManager::next_muse_discovery_key(&locked, vec![key.clone()], 1000), None);
  }
  #[test]
  fn page_pending_evidence_activates_without_claiming_endpoint_recovery() {
    let mut d = MuseDemand::default();
    d.discovered(1000, Err("muse_discovery_connect_timeout".into()));
    d.page(2000, &serde_json::json!({"pending":true,"running":false,"safe":false,"quietMs":0}));
    assert!(d.wanted && d.has_pending() && d.recovery_needed() && d.unknown);
    assert_eq!(d.status(true), "demandApproval");
    assert_eq!(d.health().error, Some("connect_timeout"));
    let epoch = d.recovery_epoch;
    d.page(3000, &serde_json::Value::Null);
    d.page(4000, &serde_json::json!({"pending":true,"safe":false}));
    assert_eq!(d.recovery_epoch, epoch);
    d.discovered(5000, Ok(false));
    assert!(d.has_pending()); // an API empty list cannot erase page evidence
    d.page(6000, &serde_json::json!({"pending":false,"running":false,"safe":true,"quietMs":0}));
    assert!(!d.has_pending() && d.external_unknown && !d.can_sleep(999000));
  }
  #[test]
  fn failed_discovery_keeps_safe_diagnostics_and_success_clears_them() {
    let mut d = MuseDemand::default();
    d.discovered(1000, Ok(false));
    d.discovered(2000, Err("muse_discovery_connect_timeout".into()));
    let h = d.health();
    assert_eq!(h.error, Some("connect_timeout"));
    assert_eq!(h.failures, 1);
    assert_eq!(h.last_success_at_ms, 1000);
    assert_eq!(h.checked_at_ms, 2000);
    assert!(d.unknown && !d.can_sleep(500000));
    d.page(3000, &sample(false, true));
    assert_eq!(d.status(true), "taskRunning");
    assert_eq!(d.health().error, Some("connect_timeout"));
    d.discovered(4000, Ok(false));
    assert_eq!(d.health().error, None);
    assert_eq!(d.health().failures, 0);
    assert_eq!(d.health().last_success_at_ms, 4000);
  }
  #[test]
  fn new_local_assignment_rechecks_after_idle_backoff_without_pulse_retry_loops() {
    let mut d = MuseDemand::default();
    for now in [1000,2000,3000] { d.discovered(now, Err("muse_discovery_connection".into())); }
    assert_eq!(d.next_check, 1803000);
    d.local(4000);
    assert_eq!(d.next_check, 4000);
    d.discovered(5000, Err("muse_discovery_connection".into()));
    let next = d.next_check;
    d.local(4000);
    d.page(6000, &sample(false, true));
    assert_eq!(d.next_check, next);
    assert!(d.unknown && d.wanted);
  }
  fn report(ids: &[&str], unidentified: bool) -> crate::protocol_muse::MuseApprovalDiscovery {
    crate::protocol_muse::MuseApprovalDiscovery { pending: !ids.is_empty() || unidentified,
      ids: ids.iter().map(|id| id.to_string()).collect(), unidentified }
  }
  #[test]
  fn exact_local_approval_can_settle_after_completion_without_reclassifying_external_work() {
    let mut d = MuseDemand::default(); d.local(1000);
    d.known_local_approvals.insert("local".into());
    d.discovered_report(2000, Ok(report(&["local"], false)));
    assert!(d.pending && !d.external_unknown);
    d.discovered_report(4000, Ok(report(&[], false)));
    quiet(&mut d, 8000, 188000);
    assert!(d.can_sleep(188000));
    d.discovered_report(192000, Ok(report(&["external","local"], false)));
    d.discovered_report(196000, Ok(report(&[], false)));
    quiet(&mut d, 196000, 376000);
    assert!(d.external_unknown && !d.can_sleep(376000));
    assert!(!d.recovery_needed());
  }
  #[test]
  fn late_local_approval_identity_reconciles_but_unidentified_external_work_remains() {
    let mut d = MuseDemand::default();
    d.discovered_report(1000, Ok(report(&["local"], false)));
    assert!(d.external_unknown);
    d.known_local_approvals.insert("local".into());
    d.discovered_report(2000, Ok(report(&[], false)));
    assert!(!d.external_unknown);
    d.discovered_report(3000, Ok(report(&[], true)));
    d.discovered_report(4000, Ok(report(&[], false)));
    assert!(d.external_unknown);
  }
  #[test]
  fn only_new_work_rearms_recovery_and_repeated_polling_keeps_backoff() {
    let mut d = MuseDemand::default();
    d.discovered_report(1000, Ok(report(&["one"], false)));
    let first = d.recovery_epoch;
    d.discovered_report(2000, Ok(report(&["one"], false)));
    assert_eq!(d.recovery_epoch, first);
    d.local_busy(3000);
    assert_eq!(d.recovery_epoch, first);
    d.activity(3500);
    assert_eq!(d.recovery_epoch, first);
    d.discovered_report(4000, Ok(report(&["two"], false)));
    assert!(d.recovery_epoch > first);
    let second = d.recovery_epoch;
    d.local(5000); assert!(d.recovery_epoch > second);
    d.discovered_report(6000, Ok(report(&["two","three"], false)));
    let third = d.recovery_epoch;
    d.discovered_report(7000, Ok(report(&["three"], false)));
    assert_eq!(d.recovery_epoch, third);
  }
  #[tokio::test]
  async fn local_task_records_use_status_and_account_identity() {
    let dir = tempfile::tempdir().unwrap();
    let manager = SessionManager::new(dir.path().to_path_buf());
    let mut locked = manager.inner.lock().await;
    let key = AccountKey { provider_id:ProviderId::muse(), uuid:Uuid::new_v4().to_string() };
    locked.store.cue_direct_chats.push(serde_json::from_value(serde_json::json!({
      "providerId":"muse","accountUuid":key.uuid,"messages":[{
        "id":"task-one","role":"assistant","status":"waiting_approval",
        "content":"completed is only text","pendingApproval":{"provider":"muse","approvalId":"approval-one","summary":"browser","options":[]}
      }]
    })).unwrap());
    assert!(manager.muse_local_work(&locked, &key));
    assert!(SessionManager::muse_local_approval_ids(&locked, &key).contains("approval-one"));
    let other = AccountKey { uuid:Uuid::new_v4().to_string(), ..key.clone() };
    assert!(SessionManager::muse_local_approval_ids(&locked, &other).is_empty());
    assert!(!manager.muse_local_work(&locked, &other));
    for status in [GroupReplyStatus::Done,GroupReplyStatus::Cancelled,GroupReplyStatus::Error] {
      locked.store.cue_direct_chats[0].messages[0].status = status;
      assert!(!manager.muse_local_work(&locked, &key));
    }
    locked.store.cue_direct_chats[0].messages[0].status = GroupReplyStatus::Streaming;
    assert!(manager.muse_local_work(&locked, &key));
  }
  #[test]
  fn a_new_recovery_episode_preserves_foreground_reload_limit() {
    let mut r = ReviewRecovery::default();
    r.attempted(1000, 1, false, true);
    r.attempted(2000, 1, false, true);
    r.attempted(3000, 1, false, true);
    assert_eq!(r.phase(4000), "recoveryExhausted");
    r.begin_episode();
    assert_eq!(r.phase(5000), "");
    assert!(r.selected_reload_used);
    assert_eq!(r.request("viewStalled", false, 5000), None);
    assert_eq!(r.request("idleStalled", true, 5000), Some(false));
  }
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
  async fn selected_connection_check_expires_without_creating_task_demand() {
    let dir = tempfile::tempdir().unwrap();
    let manager = SessionManager::new(dir.path().to_path_buf());
    let mut locked = manager.inner.lock().await;
    let key = AccountKey { provider_id: ProviderId::muse(), uuid: Uuid::new_v4().to_string() };
    let other = AccountKey { provider_id: ProviderId::muse(), uuid: Uuid::new_v4().to_string() };
    locked.active_slot = Some(ActiveSessionSlot { account_key: key.clone(), view_instance_id: 1, switch_seq: 1, committed: true });
    locked.warm_pool.insert(key.clone(), WarmDesktopEntry {
      account_key: key.clone(), view_instance_id: 1, webview_label: "connection-test".into(), popup_label: None,
      paint_ready: true, readiness: tokio::sync::watch::channel(Ok(true)).0, staged_painted: true,
      navigation_reached: true, load_gen: Arc::new(AtomicU64::new(1)), last_url: None,
      captured_identity_hint: None, watcher_running: false, probe_notify: Arc::new(tokio::sync::Notify::new()),
      last_used_ms: 1000, proxy_timeout_deadline_ms: 0, alive_flag: Arc::new(AtomicBool::new(true)),
      suspended: Arc::new(AtomicBool::new(false)),
    });
    assert_eq!(SessionManager::muse_review_demand(&locked, &key, 1000), (true, true));
    assert_eq!(SessionManager::muse_review_demand(&locked, &key, 90999), (true, true));
    assert_eq!(SessionManager::muse_review_demand(&locked, &key, 91000), (false, false));
    assert_eq!(SessionManager::muse_review_demand(&locked, &other, 1000), (false, false));
    assert!(!SessionManager::muse_has_demand(&locked, &key));
    assert!(locked.muse_demand.is_empty());
    locked.active_slot.as_mut().unwrap().committed = false;
    assert_eq!(SessionManager::muse_review_demand(&locked, &key, 2000), (false, false));
    locked.active_slot.as_mut().unwrap().committed = true;
    locked.active_slot.as_mut().unwrap().view_instance_id = 2;
    assert_eq!(SessionManager::muse_review_demand(&locked, &key, 2000), (false, false));
    locked.active_slot = None;
    assert_eq!(SessionManager::muse_review_demand(&locked, &key, 2000), (false, false));
    locked.muse_demand.entry(other.clone()).or_default().local(1000);
    assert_eq!(SessionManager::muse_review_demand(&locked, &other, 200000), (true, true));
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
