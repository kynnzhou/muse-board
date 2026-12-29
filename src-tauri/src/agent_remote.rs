//! Manager-only, session-scoped workspace ingress. Never proxy the desktop MCP socket.
use crate::session_manager::SessionManager;
use serde_json::Value;
use std::sync::Arc;
use tauri::AppHandle;

pub(crate) async fn handle(
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  action: &str,
  args: Value,
) -> Result<Value, String> {
  #[cfg(desktop)]
  {
    match action {
      "remote_status" => Ok(desktop::status(mgr)),
      "remote_start" => desktop::start(app, mgr, args).await,
      "remote_stop" => {
        if let Some(task) = desktop::shutdown() {
          let _ = task.await;
        }
        Ok(desktop::status(mgr))
      }
      _ => Err("remote_invalid".into()),
    }
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, action, args);
    Err("remote_unsupported".into())
  }
}

// Synchronous so the exit hook can reap our child before the async runtime shuts down.
pub(crate) fn stop() {
  #[cfg(desktop)]
  {
    desktop::shutdown();
  }
}

#[cfg(desktop)]
mod desktop {
  use super::*;
  use crate::{mcp_bridge::remote_workspace, workspace_api::ExportLinks};
  use serde_json::json;
  use std::{
    env, fs,
    io::{BufRead, BufReader},
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::Duration,
  };
  use tokio::{
    sync::oneshot,
    task::{JoinHandle, JoinSet},
    time,
  };
  use url::{Host, Url};
  use uuid::Uuid;

  #[derive(serde::Deserialize)]
  #[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
  enum Config {
    Lan {
      origin: String,
      port: u16,
    },
    Domain {
      origin: String,
      port: u16,
    },
    Quick {},
    Named {
      origin: String,
      tunnel: String,
      directory: PathBuf,
    },
  }

  // Check the raw authority first. URL parsers can silently discard credentials,
  // dot segments, whitespace and backslashes while normalizing an origin.
  fn validate_origin(input: &str, lan: bool) -> Result<String, String> {
    let invalid = "remote_origin";
    let raw = input.strip_suffix('/').unwrap_or(input);
    let authority = raw.strip_prefix("https://").ok_or(invalid)?;
    if authority.is_empty()
      || authority.ends_with(':')
      || !authority
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b".-:".contains(&b))
    {
      return Err(invalid.into());
    }
    let url = Url::parse(raw).map_err(|_| invalid)?;
    match url.host() {
      Some(Host::Ipv4(ip))
        if lan
          && ip.is_private()
          && authority.split(':').next() == Some(ip.to_string().as_str()) =>
      {
        ()
      }
      Some(Host::Domain(name))
        if name.contains('.')
          && name.len() <= 253
          && !name.ends_with(".localhost")
          && name.split('.').all(valid_label) =>
      {
        ()
      }
      _ => return Err(invalid.into()),
    }
    if url.port() == Some(0) {
      return Err(invalid.into());
    }
    Ok(url.origin().ascii_serialization())
  }

  fn valid_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
      && !label.starts_with('-')
      && !label.ends_with('-')
      && label
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
  }

  fn quick_origin(line: &str) -> Option<String> {
    line.split_ascii_whitespace().find_map(|word| {
      let label = word
        .strip_prefix("https://")?
        .strip_suffix(".trycloudflare.com")?;
      (valid_label(label) && label != "api").then(|| word.to_ascii_lowercase())
    })
  }

  impl Config {
    fn parse(mut input: Value) -> Result<Self, String> {
      if input.as_object_mut().and_then(|v| v.remove("confirmed")) != Some(Value::Bool(true)) {
        return Err("remote_confirm".into());
      }
      serde_json::from_value(input).map_err(|_| "remote_invalid".into())
    }

    fn settings(&self) -> Result<(&'static str, String, u16), String> {
      match self {
        Self::Lan { origin, port } | Self::Domain { origin, port } => {
          if *port < 1024 {
            return Err("remote_port".into());
          }
          let lan = matches!(self, Self::Lan { .. });
          Ok((
            if lan { "lan" } else { "domain" },
            validate_origin(origin, lan)?,
            *port,
          ))
        }
        Self::Quick {} => Ok(("quick", String::new(), 0)),
        Self::Named {
          origin,
          tunnel,
          directory,
        } => {
          let origin = validate_origin(origin, false)?;
          if origin[8..].contains(':')
            || !directory.is_absolute()
            || !Uuid::parse_str(tunnel).is_ok_and(|id| !id.is_nil() && id.to_string() == *tunnel)
          {
            return Err("remote_named".into());
          }
          #[cfg(windows)]
          if !matches!(directory.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_)))
          {
            return Err("remote_named".into());
          }
          Ok(("named", origin, 0))
        }
      }
    }
  }

  struct Connector {
    child: Option<Child>,
    home: PathBuf,
  }

  impl Drop for Connector {
    fn drop(&mut self) {
      if let Some(child) = &mut self.child {
        let _ = child.kill();
        let _ = child.wait();
      }
      let _ = fs::remove_file(self.home.join("config.yml"));
      let _ = fs::remove_dir(&self.home);
    }
  }

  fn tunnel_config(
    cmd: &mut Command,
    config: Config,
    origin: &str,
    port: u16,
  ) -> Result<Value, String> {
    let target = format!("http://127.0.0.1:{port}");
    // JSON is valid YAML. Only cloudflared opens the credential file.
    match config {
      Config::Quick {} => {
        cmd.args(["--url", &target]);
        Ok(json!({}))
      }
      Config::Named {
        tunnel, directory, ..
      } => {
        cmd
          .args(["run", "--credentials-file"])
          .arg(directory.join(format!("{tunnel}.json")))
          .arg(&tunnel);
        Ok(json!({"tunnel":tunnel, "ingress":[
          {"hostname":&origin[8..], "service":target}, {"service":"http_status:404"}
        ]}))
      }
      _ => Err("remote_invalid".into()),
    }
  }

  fn connector(
    config: Config,
    origin: String,
    port: u16,
    root: &Path,
  ) -> Result<(Connector, oneshot::Receiver<String>), String> {
    let error = "remote_connector";
    // Never use a shell, a webview-supplied executable, or the current directory.
    let path = env::var_os("PATH").ok_or(error)?;
    let exe = env::split_paths(&path)
      .filter(|p| p.is_absolute())
      .map(|p| p.join(format!("cloudflared{}", env::consts::EXE_SUFFIX)))
      .find(|p| p.is_file())
      .ok_or(error)?;
    let home = root.join(format!("remote-{}", Uuid::new_v4()));
    fs::create_dir(&home).map_err(|_| error)?;
    let mut guard = Connector { child: None, home };
    let file = guard.home.join("config.yml");
    let mut cmd = Command::new(exe);
    cmd
      .env_clear()
      .current_dir(&guard.home)
      .env("HOME", &guard.home)
      .env("USERPROFILE", &guard.home)
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::piped())
      .args(["tunnel", "--no-autoupdate", "--config"])
      .arg(&file);
    #[cfg(windows)]
    {
      use std::os::windows::process::CommandExt;
      cmd.creation_flags(0x08000000);
      if let Some(system) = env::var_os("SystemRoot") {
        cmd.env("SystemRoot", system);
      }
    }
    let settings = tunnel_config(&mut cmd, config, &origin, port)?;
    fs::write(file, settings.to_string()).map_err(|_| error)?;
    let mut child = cmd.spawn().map_err(|_| error)?;
    let stderr = child.stderr.take().expect("piped stderr");
    guard.child = Some(child);
    let (tx, rx) = oneshot::channel();
    // Drain stderr even after readiness. Never persist or forward child logs.
    std::thread::Builder::new()
      .spawn(move || {
        let mut ready = Some(tx);
        let mut address = origin;
        let mut connected = false;
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
          if ready.is_none() {
            continue;
          }
          if address.is_empty() {
            if let Some(found) = quick_origin(&line) {
              address = found;
            }
          }
          connected |= line.contains("Registered tunnel connection");
          if connected && !address.is_empty() {
            if let Some(tx) = ready.take() {
              let _ = tx.send(std::mem::take(&mut address));
            }
          }
        }
      })
      .map_err(|_| error)?;
    Ok((guard, rx))
  }

  struct Active {
    mode: &'static str,
    origin: Option<String>,
    port: u16,
    connector: Option<Connector>,
    task: JoinHandle<()>,
  }

  #[derive(Default)]
  struct State {
    active: Option<Active>,
    issue: Option<&'static str>,
  }
  static STATE: Mutex<State> = Mutex::new(State {
    active: None,
    issue: None,
  });

  impl State {
    fn snapshot(&self, enabled: bool) -> Value {
      let a = self.active.as_ref();
      json!({"enabled":enabled, "mode":a.map(|v| v.mode), "port":a.map(|v| v.port),
        "origin":a.and_then(|v| v.origin.as_deref()), "issue":self.issue})
    }
    // A cancelled worker must never update or tear down a newer listener.
    fn current(&mut self) -> Option<&mut Active> {
      self
        .active
        .as_mut()
        .filter(|a| a.task.id() == tokio::task::id())
    }
  }

  fn enabled(mgr: &SessionManager) -> bool {
    let local = mgr.get_local_mcp_status();
    local.enabled && local.running
  }

  pub(super) fn status(mgr: &SessionManager) -> Value {
    STATE.lock().unwrap().snapshot(enabled(mgr))
  }

  pub(super) fn shutdown() -> Option<JoinHandle<()>> {
    let mut state = STATE.lock().unwrap();
    state.issue = None;
    let active = state.active.take()?;
    active.task.abort();
    drop(active.connector);
    Some(active.task)
  }

  pub(super) async fn start(
    app: &AppHandle,
    mgr: &Arc<SessionManager>,
    args: Value,
  ) -> Result<Value, String> {
    let config = Config::parse(args)?;
    let (mode, origin, port) = config.settings()?;
    let root = mgr.app_data_dir().await;
    let mut state = STATE.lock().unwrap();
    if state.active.is_some() {
      return Err("remote_busy".into());
    }
    if !enabled(mgr) {
      return Err("remote_disabled".into());
    }
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|_| "remote_port")?;
    socket.set_nonblocking(true).map_err(|_| "remote_port")?;
    let port = socket.local_addr().map_err(|_| "remote_port")?.port();
    let listener = tokio::net::TcpListener::from_std(socket).map_err(|_| "remote_port")?;
    let (connector, pending, origin) = if matches!(config, Config::Quick {} | Config::Named { .. })
    {
      let (child, ready) = connector(config, origin, port, &root)?;
      (Some(child), Some(ready), None)
    } else {
      (None, None, Some(origin))
    };
    let (app, mgr) = (app.clone(), mgr.clone());
    let task = tokio::spawn(async move {
      let issue = serve(listener, app, mgr, pending).await;
      let mut state = STATE.lock().unwrap();
      if state.current().is_some() {
        state.active = None;
        state.issue = Some(issue);
      }
    });
    state.active = Some(Active {
      mode,
      origin,
      port,
      connector,
      task,
    });
    state.issue = None;
    Ok(state.snapshot(true))
  }

  async fn serve(
    listener: tokio::net::TcpListener,
    app: AppHandle,
    mgr: Arc<SessionManager>,
    pending: Option<oneshot::Receiver<String>>,
  ) -> &'static str {
    if let Some(rx) = pending {
      let Ok(Ok(origin)) = time::timeout(Duration::from_secs(45), rx).await else {
        return "remote_tunnel";
      };
      let mut state = STATE.lock().unwrap();
      let Some(active) = state.current() else {
        return "remote_disabled";
      };
      active.origin = Some(origin);
    }
    let links = Arc::new(ExportLinks::default());
    // Dropping the set on shutdown also cancels keep-alive and in-flight requests.
    let mut clients = JoinSet::new();
    let mut timer = time::interval(Duration::from_millis(500));
    loop {
      tokio::select! {
        _ = timer.tick() => {
          let mut state = STATE.lock().unwrap();
          let Some(active) = state.current() else { return "remote_disabled"; };
          if !enabled(&mgr) { return "remote_disabled"; }
          if let Some(child) = active.connector.as_mut().and_then(|c| c.child.as_mut()) {
            if !matches!(child.try_wait(), Ok(None)) { return "remote_tunnel"; }
          }
        }
        _ = clients.join_next(), if !clients.is_empty() => (),
        result = listener.accept(), if clients.len() < 32 => {
          let Ok((stream, _)) = result else { return "remote_listener"; };
          let origin = STATE.lock().unwrap().current().and_then(|a| a.origin.clone());
          let Some(origin) = origin else { return "remote_disabled"; };
          if !enabled(&mgr) { return "remote_disabled"; }
          let (app, mgr, links) = (app.clone(), mgr.clone(), links.clone());
          clients.spawn(async move {
            // This handler checks Host against the public origin before workspace/OAuth dispatch.
            let _ = remote_workspace(stream, app, mgr, origin, links).await;
          });
        }
      }
    }
  }

  #[cfg(test)]
  mod tests {
    use super::*;

    #[test]
    fn explicit_session_only() {
      let off = State::default().snapshot(true);
      assert_eq!(
        off,
        json!({"enabled":true,"mode":null,"port":null,"origin":null,"issue":null})
      );
      for args in [
        json!(null),
        json!({"mode":"quick"}),
        json!({"mode":"quick","confirmed":false}),
        json!({"mode":"quick","confirmed":true,"url":"http://localhost:1234"}),
        json!({"mode":"named","confirmed":true,"token":"stub"}),
        json!({"mode":"other","confirmed":true}),
      ] {
        assert!(Config::parse(args).is_err());
      }
      let args =
        json!({"mode":"domain","confirmed":true,"port":80,"origin":"https://board.example"});
      assert!(Config::parse(args).unwrap().settings().is_err());
    }

    #[test]
    fn only_canonical_https_authorities() {
      assert_eq!(
        validate_origin("https://Board.Example:443/", false).unwrap(),
        "https://board.example"
      );
      assert_eq!(
        validate_origin("https://192.168.1.8:8443", true).unwrap(),
        "https://192.168.1.8:8443"
      );
      assert!(validate_origin("https://192.168.1.8", false).is_err());
      for bad in [
        "http://board.example",
        "https://127.0.0.1",
        "https://10.1",
        "https://0.0.0.0",
        "https://localhost",
        "https://a.localhost",
        "https://a.example:0",
        "https://a.example:65536",
        "https://user@board.example",
        "https://a.example/.",
        "https://a.example//",
        "https://a.example?x",
        "https://a.example#x",
        "https://a.example\n",
        "https://a.example\\x",
        "https://a..example",
        "https://*.example",
        "https://a.example/path",
        "https://-a.example",
      ] {
        assert!(validate_origin(bad, true).is_err(), "{bad}");
      }
    }

    #[test]
    fn quick_uses_assigned_port_and_cloudflare_hostname() {
      let quick = Config::parse(json!({"confirmed":true,"mode":"quick"})).unwrap();
      assert_eq!(quick.settings().unwrap().2, 0);
      let mut cmd = Command::new("unused");
      tunnel_config(&mut cmd, quick, "", 41352).unwrap();
      assert!(cmd.get_args().eq(["--url", "http://127.0.0.1:41352"]));
      assert_eq!(
        quick_origin("INF | https://foo-bar-1.trycloudflare.com  |").as_deref(),
        Some("https://foo-bar-1.trycloudflare.com")
      );
      for bad in [
        "http://foo.trycloudflare.com",
        "https://foo.trycloudflare.com.invalid",
        "https://bad@ok.trycloudflare.com",
        "https://a.b.trycloudflare.com",
        "https://api.trycloudflare.com",
        "https://a.trycloudflare.com/path",
      ] {
        assert_eq!(quick_origin(bad), None);
      }
    }

    #[test]
    fn named_routes_only_the_selected_host() {
      let directory = if cfg!(windows) {
        "C:/example folder"
      } else {
        "/example folder"
      };
      let id = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
      let mut input = json!({"confirmed":true,"mode":"named","origin":"https://board.example", "tunnel":id, "directory":directory});
      let named = Config::parse(input.clone()).unwrap();
      let (_, origin, port) = named.settings().unwrap();
      assert_eq!(port, 0);
      let mut cmd = Command::new("unused");
      let cfg = tunnel_config(&mut cmd, named, &origin, 41353).unwrap();
      assert_eq!(
        cfg["ingress"],
        json!([{"hostname":"board.example","service":"http://127.0.0.1:41353"},{"service":"http_status:404"}])
      );
      assert!(!cfg.to_string().contains(directory));
      assert_eq!(
        cmd.get_args().nth(2).unwrap(),
        Path::new(directory).join(format!("{id}.json"))
      );
      for (k, v) in [
        ("tunnel", "--help"),
        ("directory", "relative"),
        ("origin", "https://board.example:8123"),
      ] {
        let old = input[k].take();
        input[k] = json!(v);
        assert!(Config::parse(input.clone()).unwrap().settings().is_err());
        input[k] = old;
      }
    }

    #[tokio::test]
    async fn stopping_pending_session_cancels_owner_and_is_idempotent() {
      let task = tokio::spawn(std::future::pending());
      STATE.lock().unwrap().active = Some(Active {
        mode: "quick",
        port: 41354,
        origin: None,
        connector: None,
        task,
      });
      // A task other than the owner cannot publish a stale tunnel address.
      let stale = tokio::spawn(async { STATE.lock().unwrap().current().is_none() });
      assert!(stale.await.unwrap());
      let owner = shutdown().unwrap();
      assert!(owner.await.unwrap_err().is_cancelled());
      assert!(shutdown().is_none());
      assert_eq!(
        STATE.lock().unwrap().snapshot(true),
        State::default().snapshot(true)
      );
    }
  }
}
