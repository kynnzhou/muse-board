use super::{
  normalize_uuid, AccountKey, AccountRecord, AppHandle, AuthState, Manager, MuseInFlightGuard, ProviderId,
  SessionManager,
};
use crate::protocol_muse::employee_profile::{Change, ProfileSession};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

// The existing per-account session API requires the handle of the owning Tauri app.
static APP: OnceLock<AppHandle> = OnceLock::new();

pub(super) fn register(app: &AppHandle) {
  APP.get_or_init(|| app.clone());
}

fn authorized<'a>(accounts: &'a [AccountRecord], id: &str) -> Result<&'a AccountRecord, String> {
  let mut matches = accounts.iter().filter(|a| a.uuid == id);
  let account = matches.next().ok_or("找不到指定 Muse 账号")?;
  if matches.next().is_some()
    || !account.provider_id.is_muse()
    || account.auth_state != AuthState::Authenticated
  {
    return Err("需要唯一且已登录的 Muse 账号".into());
  }
  Ok(account)
}

struct ProfileChannel<'a> {
  session: ProfileSession,
  _in_flight: MuseInFlightGuard<'a>,
  _lock: tokio::sync::OwnedMutexGuard<()>,
}

impl SessionManager {
  async fn employee_profile_channel(&self, account: &str) -> Result<ProfileChannel<'_>, String> {
    if normalize_uuid(account).as_deref() != Some(account) {
      return Err("请使用 Muse 账号 UUID".into());
    }
    let app = APP.get().ok_or("Muse 档案服务尚未就绪")?;
    if !app
      .try_state::<Arc<SessionManager>>()
      .is_some_and(|mgr| std::ptr::eq(mgr.inner().as_ref(), self))
    {
      return Err("Muse 账号不属于当前会话".into());
    }
    let key = AccountKey {
      provider_id: ProviderId::muse(),
      uuid: account.to_owned(),
    };
    let created = authorized(&self.inner.lock().await.store.accounts, account)?.created_at_ms;
    let lock = self
      .acquire_account_protocol_channel(&key)
      .await
      .ok_or("无法锁定 Muse 账号")?;
    let in_flight = MuseInFlightGuard::enter(&self.in_flight_protocol_muse, key.clone());
    let proxy = {
      let state = self.inner.lock().await;
      let record = authorized(&state.store.accounts, account)?;
      if record.created_at_ms != created {
        return Err("Muse 账号已变更".into());
      }
      Self::resolve_account_effective_proxy(&state.store, record)?
    };
    let header = self
      .read_protocol_cookie_header_for_key(app, &key)
      .await
      .map_err(|_| "无法使用 Muse 登录会话")?;
    let session = ProfileSession::open(proxy.as_ref(), &header).await?;
    // The account can be removed or signed out while the connection is opening.
    if authorized(&self.inner.lock().await.store.accounts, account)?.created_at_ms != created {
      return Err("Muse 账号已变更".into());
    }
    Ok(ProfileChannel {
      session,
      _in_flight: in_flight,
      _lock: lock,
    })
  }

  pub(crate) async fn employee_profile_read(
    &self,
    account: &str,
  ) -> Result<BTreeMap<String, Vec<u8>>, String> {
    self.employee_profile_channel(account).await?.session.read().await
  }

  pub(crate) async fn employee_profile_write(
    &self,
    account: &str,
    path: &str,
    data: Option<&[u8]>,
  ) -> Result<(), String> {
    let change = Change::new(path, data)?;
    self
      .employee_profile_channel(account)
      .await?
      .session
      .write(change)
      .await
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_unique_authenticated_muse_records_by_id() {
    let mut record: AccountRecord = serde_json::from_value(serde_json::json!({
      "uuid": "id", "alias": "name", "providerId": "muse", "createdAtMs": 1
    }))
    .unwrap();
    assert!(authorized(&[record.clone()], "id").is_err());
    record.auth_state = AuthState::Authenticated;
    assert!(authorized(&[record.clone()], "id").is_ok());
    assert!(authorized(&[record.clone()], "name").is_err());
    assert!(authorized(&[record.clone(), record.clone()], "id").is_err());
    record.provider_id = ProviderId::cue();
    assert!(authorized(&[record], "id").is_err());
  }
}
