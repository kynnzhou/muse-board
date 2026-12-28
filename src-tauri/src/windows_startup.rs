//! Minimal local startup trace. Do not write exception text, arguments or user paths.
use std::{
  fs,
  io::Write,
  path::PathBuf,
  sync::atomic::{AtomicBool, Ordering},
};
use windows::{
  core::{w, HSTRING},
  Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
};

static REPORTED: AtomicBool = AtomicBool::new(false);

fn path() -> Option<PathBuf> {
  Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join(r"Muse Board\logs\startup.log"))
}

pub fn trace(stage: &str) {
  let Some(path) = path() else { return };
  if let Some(dir) = path.parent() {
    let _ = fs::create_dir_all(dir);
  }
  if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
    let time = std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .unwrap_or_default();
    let _ = writeln!(
      file,
      "{} pid={} {}",
      time.as_millis(),
      std::process::id(),
      stage
    );
  }
}

pub fn report(hint: &str) {
  if REPORTED.swap(true, Ordering::Relaxed) {
    return;
  }
  let body = HSTRING::from(format!("{hint}\n\n请在安装目录双击 Diagnose.cmd 查看启动记录。\n%LOCALAPPDATA%\\Muse Board\\logs\\startup.log"));
  unsafe {
    let _ = MessageBoxW(None, &body, w!("Muse Board 启动失败"), MB_OK | MB_ICONERROR);
  }
}

pub fn init() {
  // WebView2 gives this inherited override priority over every per-account data directory.
  // Clear it for this process before starting the runtime so profiles stay isolated.
  std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER");
  if let Some(path) = path() {
    if path.metadata().is_ok_and(|m| m.len() > 128 * 1024) {
      let _ = fs::rename(&path, path.with_extension("previous.log"));
    }
  }
  trace(concat!("launch ", env!("CARGO_PKG_VERSION")));
  let main_id = std::thread::current().id();
  let previous = std::panic::take_hook();
  std::panic::set_hook(Box::new(move |info| {
    if let Some(loc) = info.location() {
      let file = loc.file().rsplit(['/', '\\']).next().unwrap_or("?");
      trace(&format!("panic {file}:{}:{}", loc.line(), loc.column()));
    }
    if std::thread::current().id() == main_id && !super::MANAGER_UI_MOUNTED.load(Ordering::SeqCst) {
      report("主窗口初始化中断。请完全退出后重试。");
    }
    previous(info);
  }));
  trace(&format!(
    "windows build={:?}",
    super::platform::windows_os_build_number()
  ));
}

pub fn webview_error(err: &tauri::Error) {
  if let tauri::Error::Runtime(tauri_runtime::Error::CreateWebview(inner)) = err {
    if let Some(wry::Error::WebView2Error(webview2_com::Error::WindowsError(e))) =
      inner.downcast_ref::<wry::Error>()
    {
      trace(&format!("webview failed HRESULT=0x{:08X}", e.code().0));
      return;
    }
  }
  trace("webview creation failed");
}
