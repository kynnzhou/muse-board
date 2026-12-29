//! Muse profile I/O. No media fallbacks, chat requests or automatic retries of append operations.
use super::{
  auth_check, build_protocol_http_client, connect_muse_noise, percent_encode_path_segment, MuseNoiseConn,
  ProtocolOutcome, MUSE_FS_CHUNK_BYTES, SERVICE_DAEMON,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

const HOME: [&str; 8] = [
  "IDENTITY.md",
  "SOUL.md",
  "MEMORY.md",
  "USER.md",
  "AGENTS.md",
  "TOOLS.md",
  "HEARTBEAT.md",
  "PROACTIVE_PREFERENCES.md",
];
const SKILLS: &str = "workspace/custom-skills";
const KEEP: &str = ".muse4ai-keep";
const MARKER: &[u8] = b"muse4ai\n";
const MAX_FILE: usize = 4 * 1024 * 1024;
const MAX_TOTAL: usize = 64 * 1024 * 1024;
const MAX_FILES: usize = 2000;
const MAX_DIRS: usize = 2000;
const MAX_DEPTH: usize = 32;
const INVALID: &str = "Muse 档案响应无效或不完整";
const LIMIT: &str = "Muse 档案超出大小或数量限制";
const REFUSED: &str = "不允许操作此 Muse 档案路径";

fn valid_segment(name: &str) -> bool {
  let stem = name
    .split('.')
    .next()
    .unwrap_or_default()
    .trim_end()
    .to_ascii_uppercase();
  !name.is_empty()
    && !name.ends_with([' ', '.'])
    && !name.contains(char::is_control)
    && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
    && !matches!(stem.as_str(), "CON" | "AUX" | "NUL" | "PRN")
    && !(stem.len() == 4
      && (stem.starts_with("COM") || stem.starts_with("LPT"))
      && stem.as_bytes()[3].is_ascii_digit())
}

fn nested(path: &str) -> bool {
  (path.starts_with("memory/") || path.starts_with("workspace/custom-skills/"))
    && path.encode_utf16().count() <= 512
    && path.matches('/').count() <= MAX_DEPTH
    && path.split('/').all(|s| valid_segment(s) && s != KEEP)
}

pub(crate) struct Change<'a> {
  path: &'a str,
  data: Option<&'a [u8]>,
}

impl<'a> Change<'a> {
  pub(crate) fn new(path: &'a str, data: Option<&'a [u8]>) -> Result<Self, String> {
    if !(nested(path) || (data.is_some() && HOME.contains(&path))) {
      return Err(REFUSED.into());
    }
    if data.is_some_and(|bytes| bytes.len() > MAX_FILE) {
      return Err(LIMIT.into());
    }
    Ok(Self { path, data })
  }
}

pub(crate) struct ProfileSession(MuseNoiseConn);

impl ProfileSession {
  pub(crate) async fn open(proxy: Option<&url::Url>, header: &str) -> Result<Self, String> {
    match auth_check(proxy, header).await {
      ProtocolOutcome::Ok(true) => (),
      ProtocolOutcome::NeedsAuth(_) => return Err("请重新登录 Muse 账号".into()),
      _ => return Err("无法确认 Muse 登录状态".into()),
    }
    let client = build_protocol_http_client(proxy, 20)?;
    match connect_muse_noise(&client, proxy, header).await {
      ProtocolOutcome::Ok(conn) => Ok(Self(conn)),
      ProtocolOutcome::NeedsAuth(_) => Err("请重新登录 Muse 账号".into()),
      _ => Err("无法连接 Muse 文件服务".into()),
    }
  }

  pub(crate) async fn read(&mut self) -> Result<BTreeMap<String, Vec<u8>>, String> {
    read_profile(self).await
  }

  pub(crate) async fn write(&mut self, change: Change<'_>) -> Result<(), String> {
    apply(self, change).await
  }
}

trait Daemon {
  async fn request(&mut self, route: &str, body: Option<Value>) -> Result<(u64, Vec<u8>), String>;
}

impl Daemon for ProfileSession {
  async fn request(&mut self, route: &str, body: Option<Value>) -> Result<(u64, Vec<u8>), String> {
    let method = if body.is_some() { "POST" } else { "GET" };
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let timeout = Duration::from_secs(if route == "/fs/write" || method == "GET" {
      120
    } else {
      45
    });
    self
      .0
      .unary_raw(SERVICE_DAEMON, method, route, payload.as_bytes(), timeout)
      .await
      .map_err(|_| format!("Muse 文件请求中断或超时 {route}"))
  }
}

// Only a structured file-service not_found can mean absence. A gateway 404 is an error.
async fn post(fs: &mut impl Daemon, route: &str, body: Value) -> Result<Option<Value>, String> {
  let path = body["path"].as_str().ok_or(REFUSED)?.to_owned();
  let (status, bytes) = fs.request(route, Some(body)).await?;
  if status != 200 && status != 404 {
    return Err(format!("Muse {route} HTTP {status} {path}"));
  }
  let v: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
  let result = v.get("result").unwrap_or(&v);
  for obj in [&v, result] {
    if let Some(echo) = obj.get("path") {
      let actual = echo.as_str().ok_or(INVALID)?;
      let relative = actual.strip_prefix('/').unwrap_or(actual);
      if relative != path && !(path == "." && actual == "/") {
        return Err(format!("Muse 响应路径不匹配 {path}"));
      }
    }
  }
  if status == 404 && v["ok"] == false && v["error"]["code"] == "not_found" {
    return Ok(None);
  }
  for obj in [&v, result] {
    if status != 200
      || !obj.is_object()
      || !obj["error"].is_null()
      || ["ok", "success"]
        .iter()
        .any(|k| obj.get(*k).is_some_and(|ok| ok != true))
    {
      return Err(format!("{INVALID} {route} {path}"));
    }
  }
  if matches!(route, "/fs/write" | "/fs/delete") && v["ok"] != true && result["ok"] != true {
    return Err(INVALID.into());
  }
  Ok(Some(v))
}

#[derive(PartialEq, Eq, Debug)]
enum Kind {
  File,
  Dir,
}

fn kind(entry: &Value) -> Result<Kind, String> {
  if let (Some(a), Some(b)) = (entry.get("type"), entry.get("kind")) {
    if a != b {
      return Err(INVALID.into());
    }
  }
  match entry
    .get("type")
    .or_else(|| entry.get("kind"))
    .and_then(Value::as_str)
  {
    Some("file") => Ok(Kind::File),
    Some("dir" | "directory" | "folder") => Ok(Kind::Dir),
    _ => Err(INVALID.into()),
  }
}

// Keep the original modified value, if supplied. A second pass detects changes during download.
type Manifest = BTreeMap<String, (usize, Value)>;

async fn manifest(fs: &mut impl Daemon) -> Result<Manifest, String> {
  let mut files = BTreeMap::new();
  let mut total = 0;
  let mut todo = vec![String::from(".")];
  let mut dirs = 0;
  while let Some(dir) = todo.pop() {
    let Some(reply) = post(fs, "/fs/list", json!({"path":dir})).await? else {
      // workspace itself must not be listed. Its custom-skills child is the only speculative list.
      if dir == SKILLS {
        continue;
      }
      return Err(format!("Muse 档案目录不存在 {dir}"));
    };
    let list = reply.get("result").unwrap_or(&reply);
    let entries = list["entries"].as_array().ok_or(INVALID)?;
    if entries.len() > 5000 {
      return Err(LIMIT.into());
    }
    for obj in [&reply, list] {
      if ["truncated", "hasMore", "has_more"]
        .iter()
        .any(|key| obj.get(*key).is_some_and(|v| v != false))
        || ["nextCursor", "next_cursor", "nextPageToken"]
          .iter()
          .any(|key| !obj[*key].is_null() && obj[*key] != "")
        || obj
          .get("total")
          .is_some_and(|n| n.as_u64() != Some(entries.len() as u64))
      {
        return Err(INVALID.into());
      }
    }
    let mut names = HashSet::new();
    for entry in entries {
      let name = entry["name"].as_str().ok_or(INVALID)?;
      if name.is_empty() || name.contains(['/', '\\']) || matches!(name, "." | "..") || !names.insert(name) {
        return Err(INVALID.into());
      }
      let path = if dir == "." {
        name.to_owned()
      } else {
        format!("{dir}/{name}")
      };
      let directory = match dir.as_str() {
        "." => match name {
          "memory" | "config" | "workspace" => true,
          _ if HOME.contains(&name) => false,
          _ => continue,
        },
        "config" if matches!(name, "home.yaml" | "skills.yaml") => false,
        "config" => continue,
        _ => {
          if name != KEEP && !nested(&path) {
            return Err(REFUSED.into());
          }
          name != KEEP && kind(entry)? == Kind::Dir
        }
      };
      if directory {
        if kind(entry)? != Kind::Dir || path.split('/').count() > MAX_DEPTH {
          return Err(INVALID.into());
        }
        dirs += 1;
        if dirs > MAX_DIRS {
          return Err(LIMIT.into());
        }
        todo.push(if path == "workspace" {
          SKILLS.to_owned()
        } else {
          path
        });
      } else {
        if kind(entry)? != Kind::File {
          return Err(INVALID.into());
        }
        let size = entry["size"].as_u64().ok_or(INVALID)?;
        if size > MAX_FILE as u64 {
          return Err(LIMIT.into());
        }
        total += size as usize;
        if total > MAX_TOTAL || files.len() >= MAX_FILES {
          return Err(LIMIT.into());
        }
        let modified = entry
          .get("modifiedAt")
          .or_else(|| entry.get("modified_ms"))
          .unwrap_or(&entry["mtime"]);
        files.insert(path, (size as usize, modified.clone()));
      }
    }
  }
  Ok(files)
}

async fn raw(fs: &mut impl Daemon, path: &str, size: usize) -> Result<Vec<u8>, String> {
  // /fs/read injects a note into home files. Only raw preserves binary and zero-length content.
  let encoded = path
    .split('/')
    .map(percent_encode_path_segment)
    .collect::<Vec<_>>()
    .join("/");
  let (status, bytes) = fs.request(&format!("/fs/raw/{encoded}"), None).await?;
  if status != 200 || bytes.len() != size {
    return Err(format!("Muse 档案读取不完整 {path} (HTTP {status})"));
  }
  Ok(bytes)
}

async fn read_profile(fs: &mut impl Daemon) -> Result<BTreeMap<String, Vec<u8>>, String> {
  let expected = manifest(fs).await?;
  let mut files = BTreeMap::new();
  for (path, (size, _)) in &expected {
    let bytes = raw(fs, path, *size).await?;
    if path.ends_with("/.muse4ai-keep") {
      if bytes != MARKER {
        return Err(format!("Muse 档案占位文件冲突 {path}"));
      }
    } else {
      files.insert(path.clone(), bytes);
    }
  }
  if manifest(fs).await? != expected {
    return Err("读取期间 Muse 档案已变更，请重新同步".into());
  }
  Ok(files)
}

async fn stat(fs: &mut impl Daemon, path: &str) -> Result<Option<(Kind, Option<u64>)>, String> {
  let Some(v) = post(fs, "/fs/stat", json!({"path":path})).await? else {
    return Ok(None);
  };
  let entry = v.get("result").unwrap_or(&v);
  Ok(Some((kind(entry)?, entry["size"].as_u64())))
}

async fn remove(fs: &mut impl Daemon, path: &str, marker: bool) -> Result<(), String> {
  match stat(fs, path).await? {
    None => return Ok(()),
    Some((Kind::File, size)) if !marker || size == Some(MARKER.len() as u64) => (),
    _ => return Err(format!("拒绝删除 Muse 目录或冲突文件 {path}")),
  }
  if marker && raw(fs, path, MARKER.len()).await? != MARKER {
    return Err(format!("Muse 档案占位文件冲突 {path}"));
  }
  post(fs, "/fs/delete", json!({"path":path, "recursive":false})).await?;
  Ok(())
}

async fn upload(fs: &mut impl Daemon, path: &str, bytes: &[u8], create_parent: bool) -> Result<(), String> {
  // An empty file is one overwrite. A lost append may have landed, so stop and let the caller reconcile.
  for i in 0..bytes.len().div_ceil(MUSE_FS_CHUNK_BYTES).max(1) {
    let offset = i * MUSE_FS_CHUNK_BYTES;
    let piece = &bytes[offset..bytes.len().min(offset + MUSE_FS_CHUNK_BYTES)];
    post(
      fs,
      "/fs/write",
      json!({
        "path":path, "data_base64":STANDARD.encode(piece), "overwrite":i == 0,
        "append":i != 0, "create_parent":create_parent && i == 0
      }),
    )
    .await?
    .ok_or("Muse 档案写入目标不存在")?;
  }
  Ok(())
}

async fn apply(fs: &mut impl Daemon, Change { path, data }: Change<'_>) -> Result<(), String> {
  let mut markers = Vec::new();
  let mut create_parent = false;
  for (end, _) in path.match_indices('/') {
    let dir = &path[..end];
    match stat(fs, dir).await? {
      Some((Kind::Dir, _)) => continue,
      Some(_) => return Err(format!("Muse 档案父路径不是目录 {dir}")),
      None if data.is_none() => return Ok(()),
      // Never create a placeholder outside custom-skills in the user's workspace.
      None if dir == "workspace" => return Err("Muse 工作区不存在".into()),
      None => (),
    }
    // Muse can only create one missing level per write. The last level needs no placeholder.
    if !path[end + 1..].contains('/') {
      create_parent = true;
    } else {
      let marker = format!("{dir}/{KEEP}");
      if marker.encode_utf16().count() > 512 {
        return Err(REFUSED.into());
      }
      upload(fs, &marker, MARKER, true).await?;
      markers.push(marker);
    }
  }
  let Some(bytes) = data else {
    return remove(fs, path, false).await;
  };
  if !create_parent && matches!(stat(fs, path).await?, Some((Kind::Dir, _))) {
    return Err(format!("Muse 档案路径是目录 {path}"));
  }
  upload(fs, path, bytes, create_parent).await?;
  for marker in markers {
    remove(fs, &marker, true).await?;
  }
  Ok(())
}

#[cfg(test)]
mod tests;
