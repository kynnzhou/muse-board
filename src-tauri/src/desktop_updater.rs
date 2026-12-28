//! Muse Board desktop releases. SingleFlight adapted from DeskBase 1bb8730
//! (Copyright 2026 lzlkyb contributors, see notices/DeskBase-LICENSE.txt).
use serde::{Deserialize, Serialize};
use std::{
  sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
  },
  time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

const REPO: &str = "https://github.com/kynnzhou/muse-board/releases";
const API: &str = "https://api.github.com/repos/kynnzhou/muse-board/releases/latest";
const LIMIT: usize = 256 * 1024 * 1024;
static BUSY: AtomicBool = AtomicBool::new(false);
struct SingleFlight;
impl SingleFlight {
  fn acquire() -> Result<Self, String> {
    BUSY
      .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
      .map(|_| Self)
      .map_err(|_| "已有更新操作进行中，请稍后重试".into())
  }
}
impl Drop for SingleFlight {
  fn drop(&mut self) {
    BUSY.store(false, Ordering::SeqCst);
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
  current_version: String,
  latest_version: String,
  has_update: bool,
  release_notes: String,
  pub_date: Option<String>,
  release_page_url: String,
  size: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstallUpdateRequest {
  version: String,
  action: Action,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
  Download,
  Install,
}
#[derive(Serialize)]
pub struct InstallUpdateOutcome {
  pub status: String,
  pub message: String,
}
#[derive(Clone, Serialize)]
pub struct UpdateProgressEvent {
  pub stage: String,
  pub downloaded: u64,
  pub total: Option<u64>,
  pub percent: Option<u8>,
  pub message: String,
}
struct Package {
  update: Update,
  bytes: Vec<u8>,
}
static READY: std::sync::Mutex<Option<Package>> = std::sync::Mutex::new(None);

fn asset_name(target: &str, version: &str) -> Result<String, String> {
  let suffix = match target {
    "darwin-aarch64" => "macOS-Apple-Silicon.app.tar.gz",
    "windows-x86_64" => "Windows-x64-Setup.exe",
    _ => return Err("当前系统或处理器尚无官方更新包".into()),
  };
  Ok(format!("Muse-Board-{version}-{suffix}"))
}
fn target() -> Result<String, String> {
  tauri_plugin_updater::target().ok_or_else(|| "无法识别当前平台".into())
}
fn validate_asset(target: &str, version: &str, url: &str) -> Result<(), String> {
  let name = asset_name(target, version)?;
  if url != format!("{REPO}/download/v{version}/{name}") {
    return Err("更新包与 Muse Board 官方发布地址不匹配".into());
  }
  Ok(())
}
fn client() -> Result<reqwest::Client, String> {
  reqwest::Client::builder()
    .user_agent(concat!("MuseBoard/", env!("CARGO_PKG_VERSION")))
    .https_only(true)
    .connect_timeout(Duration::from_secs(8))
    .build()
    .map_err(|_| "无法初始化更新连接".into())
}
async fn fetch(
  client: &reqwest::Client,
  url: &str,
  max: usize,
  mut progress: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, String> {
  let seconds = if max == LIMIT { 300 } else { 15 };
  for attempt in 0..=2 {
    if attempt > 0 {
      tokio::time::sleep(Duration::from_millis(500 << attempt)).await;
    }
    let mut response = match client
      .get(url)
      .timeout(Duration::from_secs(seconds))
      .send()
      .await
    {
      Ok(r) if r.status().is_server_error() && attempt < 2 => continue,
      Ok(r) if r.status().as_u16() == 404 => return Err("GitHub 尚未提供对应的更新文件".into()),
      Ok(r) if !r.status().is_success() => {
        return Err(format!("更新服务暂不可用（HTTP {}）", r.status().as_u16()))
      }
      Ok(r) => r,
      Err(_) if attempt < 2 => continue,
      Err(_) => return Err("连接 GitHub 失败，请检查网络或系统代理后重试".into()),
    };
    let total = response.content_length();
    if total.is_some_and(|n| n > max as u64) {
      return Err("更新文件过大".into());
    }
    let mut bytes = Vec::new();
    let mut last = Instant::now();
    loop {
      match response.chunk().await {
        Ok(Some(chunk)) => {
          if bytes.len() + chunk.len() > max {
            return Err("更新文件超过大小限制".into());
          }
          bytes.extend_from_slice(&chunk);
          if last.elapsed() >= Duration::from_millis(160) {
            progress(bytes.len() as u64, total);
            last = Instant::now();
          }
        }
        Ok(None) if !bytes.is_empty() && total.is_none_or(|n| n == bytes.len() as u64) => {
          progress(bytes.len() as u64, total);
          return Ok(bytes);
        }
        _ => break,
      }
    }
  }
  Err("下载中断，请重新下载".into())
}
async fn json(client: &reqwest::Client, url: &str) -> Result<serde_json::Value, String> {
  let bytes = fetch(client, url, 1024 * 1024, |_, _| {}).await?;
  serde_json::from_slice(&bytes).map_err(|_| "GitHub 返回的更新清单格式不正确".into())
}
async fn manifest(client: &reqwest::Client) -> Result<serde_json::Value, String> {
  let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
  let endpoint = config["plugins"]["updater"]["endpoints"][0]
    .as_str()
    .unwrap();
  let error = match json(client, endpoint).await {
    Ok(data) => return Ok(data),
    Err(e) => e,
  };
  // Resolve a failed latest redirect via GitHub's release API. Never trust an arbitrary asset URL.
  let release = json(client, API).await.map_err(|_| error)?;
  let tag = release["tag_name"]
    .as_str()
    .filter(|t| t.starts_with('v') && t[1..].chars().all(|c| c.is_ascii_digit() || c == '.'))
    .ok_or("无法识别正式版本号")?;
  json(client, &format!("{REPO}/download/{tag}/updater.json")).await
}
async fn resolve(app: &AppHandle, client: &reqwest::Client) -> Result<Option<Update>, String> {
  let key = target()?;
  asset_name(&key, "0")?;
  let raw = manifest(client).await?;
  let updater = app
    .updater_builder()
    .target(key.clone())
    .build()
    .map_err(|_| "当前环境无法配置自动更新")?;
  let update = updater
    .restore_update(raw)
    .map_err(|_| "发布清单无效或缺少当前平台的更新包")?;
  if let Some(u) = &update {
    validate_asset(&key, &u.version, u.download_url.as_str())?;
  }
  Ok(update)
}
pub async fn check_for_updates(app: &AppHandle) -> Result<UpdateCheckResult, String> {
  let _guard = SingleFlight::acquire()?;
  let current = app.package_info().version.to_string();
  let update = resolve(app, &client()?).await?;
  let key = target()?;
  Ok(UpdateCheckResult {
    latest_version: update
      .as_ref()
      .map_or_else(|| current.clone(), |u| u.version.clone()),
    current_version: current,
    has_update: update.is_some(),
    release_notes: update
      .as_ref()
      .and_then(|u| u.body.clone())
      .unwrap_or_default()
      .chars()
      .take(6000)
      .collect(),
    pub_date: update
      .as_ref()
      .and_then(|u| u.raw_json["pub_date"].as_str().map(String::from)),
    size: update
      .as_ref()
      .and_then(|u| u.raw_json["platforms"][&key]["size"].as_u64()),
    release_page_url: format!("{REPO}/latest"),
  })
}
fn emit(app: &AppHandle, stage: &str, downloaded: u64, total: Option<u64>, message: &str) {
  let _ = app.emit_to(
    "manager",
    "update-progress",
    UpdateProgressEvent {
      stage: stage.into(),
      downloaded,
      total,
      percent: total
        .filter(|&n| n > 0)
        .map(|n| ((downloaded * 100 / n).min(100)) as u8),
      message: message.into(),
    },
  );
}
fn verify_version(actual: &str, expected: &str) -> Result<(), String> {
  if actual != expected {
    return Err("发布版本已变化，请重新检查并确认新版".into());
  }
  Ok(())
}
async fn ensure_idle(app: &AppHandle) -> Result<(), String> {
  use crate::storage::GroupReplyStatus::*;
  let manager = app.state::<Arc<crate::session_manager::SessionManager>>();
  let state = manager.get_snapshot().await;
  let reserved = crate::workspace::reservations(&manager.app_data_dir().await)?;
  if reserved["accounts"].as_array().is_none_or(|ids| !ids.is_empty()) || state
    .group_chats
    .iter()
    .flat_map(|g| &g.messages)
    .chain(state.cue_direct_chats.iter().flat_map(|c| &c.messages))
    .chain(state.cue_direct_chats.iter().flat_map(|c| &c.archived_topics).flat_map(|t| &t.messages))
    .any(|m| matches!(m.status, Queued | Sending | Streaming | WaitingApproval))
  {
    return Err("还有任务执行中或正在等待审批，请处理完再安装".into());
  }
  Ok(())
}
pub async fn download_and_install_update(
  app: &AppHandle,
  request: InstallUpdateRequest,
) -> Result<InstallUpdateOutcome, String> {
  let _guard = SingleFlight::acquire()?;
  match request.action {
    Action::Download => {
      let client = client()?;
      let update = resolve(app, &client)
        .await?
        .ok_or("当前没有可用更新，请重新检查")?;
      verify_version(&update.version, &request.version)?;
      let bytes = fetch(&client, update.download_url.as_str(), LIMIT, |n, total| {
        emit(app, "downloading", n, total, "正在下载")
      })
      .await?;
      let n = bytes.len() as u64;
      emit(app, "verifying", n, Some(n), "正在校验签名与版本");
      update
        .verify(&bytes)
        .map_err(|_| "更新包签名或版本校验失败，已阻止安装")?;
      *READY.lock().map_err(|_| "无法暂存更新包")? = Some(Package { update, bytes });
      Ok(InstallUpdateOutcome {
        status: "ready".into(),
        message: "已验证更新包".into(),
      })
    }
    Action::Install => {
      if cfg!(debug_assertions) {
        return Err("开发环境仅支持检查和验证下载".into());
      }
      #[cfg(target_os = "macos")]
      if !std::env::current_exe().is_ok_and(|p| {
        p.ancestors()
          .nth(3)
          .is_some_and(|a| a.extension().is_some_and(|e| e == "app"))
      }) {
        return Err("请从已安装的 Muse Board.app 中更新".into());
      }
      // Prevent a new workspace dispatch between the final check and installation.
      let _dispatch = crate::workspace::GATE.lock().await;
      if let Err(message) = ensure_idle(app).await {
        return Ok(InstallUpdateOutcome {
          status: "busy".into(),
          message,
        });
      }
      let package = {
        let mut pending = READY.lock().map_err(|_| "无法读取更新包")?;
        let ready = pending.as_ref().ok_or("更新包已失效，请重新下载")?;
        verify_version(&ready.update.version, &request.version)?;
        pending.take().unwrap()
      };
      tauri::async_runtime::spawn_blocking(move || package.update.install(&package.bytes))
        .await
        .map_err(|_| "更新安装任务已中断")?
        .map_err(|e| format!("安装失败，请确认应用所在目录可写或前往发布页下载。{e}"))?;
      app.request_restart();
      Ok(InstallUpdateOutcome {
        status: "restarting".into(),
        message: "正在重启 Muse Board".into(),
      })
    }
  }
}
pub async fn open_external_url(app: &AppHandle, raw_url: &str) -> Result<(), String> {
  let parsed = Url::parse(raw_url.trim()).map_err(|_| "无效的链接地址".to_string())?;
  if !matches!(parsed.scheme(), "https" | "http") {
    return Err("仅支持打开 HTTP/HTTPS 链接".to_string());
  }

  #[cfg(desktop)]
  {
    let _ = app;
    crate::platform::open_external_browser(parsed.as_str())
  }

  #[cfg(mobile)]
  {
    crate::platform::mobile::open_external_url(app, parsed.as_str()).await
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;
  #[test]
  fn single_flight_and_source_binding() {
    let guard = SingleFlight::acquire().unwrap();
    assert!(SingleFlight::acquire().is_err());
    drop(guard);
    assert!(SingleFlight::acquire().is_ok());
    assert!(verify_version("1.1.0", "1.2.0").is_err());
    let url = format!("{REPO}/download/v1.1.0/Muse-Board-1.1.0-Windows-x64-Setup.exe");
    assert!(validate_asset("windows-x86_64", "1.1.0", &url).is_ok());
    assert!(validate_asset("darwin-aarch64", "1.1.0", &url).is_err());
    assert!(validate_asset("windows-x86_64", "1.1.0", &url.replace("kynnzhou", "other")).is_err());
    assert!(serde_json::from_value::<InstallUpdateRequest>(
      json!({"version":"1.1.0","action":"install","downloadUrl":url})
    )
    .is_err());
  }

  fn mock_app(version: &str) -> tauri::App<tauri::test::MockRuntime> {
    use tauri::test::{mock_builder, mock_context, noop_assets};
    let mut context = mock_context(noop_assets());
    let config: serde_json::Value =
      serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    context
      .config_mut()
      .plugins
      .0
      .insert("updater".into(), config["plugins"]["updater"].clone());
    context.package_info_mut().version = version.parse().unwrap();
    mock_builder()
      .plugin(tauri_plugin_updater::Builder::new().build())
      .build(context)
      .unwrap()
  }
  #[test]
  fn equal_and_older_versions_are_ignored() {
    let app = mock_app("1.0.0");
    for version in ["1.0.0", "0.9.1"] {
      let manifest = json!({"version":version,"platforms":{}});
      assert!(app
        .updater()
        .unwrap()
        .restore_update(manifest)
        .unwrap()
        .is_none());
    }
  }
  #[test]
  #[ignore = "requires signed release directory MUSE_TEST_RELEASE"]
  fn signed_release_pair() {
    let folder = std::path::PathBuf::from(std::env::var_os("MUSE_TEST_RELEASE").unwrap());
    let manifest: serde_json::Value =
      serde_json::from_slice(&std::fs::read(folder.join("updater.json")).unwrap()).unwrap();
    let from = std::env::var("MUSE_TEST_FROM_VERSION").unwrap_or_else(|_| "0.0.1".into());
    let app = mock_app(&from);
    let tmp = tempfile::tempdir().unwrap();
    let bundle = tmp.path().join("Muse Board.app");
    let exe = bundle.join("Contents/MacOS/multi-agent-account-manager");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::write(&exe, b"old").unwrap();
    for target in ["darwin-aarch64", "windows-x86_64"] {
      let updater = app
        .updater_builder()
        .target(target)
        .executable_path(&exe)
        .build()
        .unwrap();
      let update = updater.restore_update(manifest.clone()).unwrap().unwrap();
      validate_asset(target, &update.version, update.download_url.as_str()).unwrap();
      let mut bytes =
        std::fs::read(folder.join(asset_name(target, &update.version).unwrap())).unwrap();
      update.verify(&bytes).unwrap();
      let mut mismatch = manifest.clone();
      mismatch["version"] = json!("999.0.0");
      assert!(updater
        .restore_update(mismatch)
        .unwrap()
        .unwrap()
        .verify(&bytes)
        .is_err());
      bytes[0] ^= 1;
      assert!(update.verify(&bytes).is_err());
      bytes[0] ^= 1;
      #[cfg(target_os = "macos")]
      if target == "darwin-aarch64" {
        update.install(&bytes).unwrap();
        assert!(exe.metadata().unwrap().len() > 100000);
        assert!(std::process::Command::new("codesign")
          .args(["--verify", "--deep", "--strict"])
          .arg(&bundle)
          .status()
          .unwrap()
          .success());
      }
    }
  }
  #[test]
  #[ignore = "checks the public channel after publishing"]
  fn live_release_check() {
    let _ = crate::platform::default_rustls_crypto_provider().install_default();
    let app = mock_app(env!("CARGO_PKG_VERSION"));
    let raw = tauri::async_runtime::block_on(async { manifest(&client().unwrap()).await.unwrap() });
    assert_eq!(raw["version"], env!("CARGO_PKG_VERSION"));
    if let Ok(from) = std::env::var("MUSE_TEST_FROM_VERSION") {
      let previous = mock_app(&from);
      for key in ["darwin-aarch64", "windows-x86_64"] {
        let update = previous
          .updater_builder()
          .target(key)
          .build()
          .unwrap()
          .restore_update(raw.clone())
          .unwrap()
          .expect("previous version should discover the published update");
        assert_eq!(update.version, env!("CARGO_PKG_VERSION"));
        validate_asset(key, &update.version, update.download_url.as_str()).unwrap();
        println!("{key} {from} -> {}", update.version);
      }
    }
    assert!(app
      .updater()
      .unwrap()
      .restore_update(raw)
      .unwrap()
      .is_none());
  }
}
