use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedAsset {
  pub id: String,
  pub name: String,
  #[serde(skip)]
  pub path: String,
  pub mime_type: String,
  pub size_bytes: u64,
  #[serde(skip)]
  pub sha256: String,
  pub archived_at_ms: u64,
  pub provider_id: Option<String>,
  pub account_uuid: Option<String>,
  pub source_kind: String,
  pub source_id: String,
  pub source_message_id: String,
  pub task_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSource {
  pub original_name: String,
  pub mime_type: String,
  pub provider_id: Option<String>,
  pub account_uuid: Option<String>,
  pub source_kind: String,
  pub source_id: String,
  pub source_message_id: String,
  pub cache_file: String,
  pub task_id: Option<String>,
}

fn db_path(root: &Path) -> PathBuf {
  root.join("index.sqlite3")
}

fn connect(root: &Path) -> Result<Connection, String> {
  fs::create_dir_all(root).map_err(|e| format!("创建本地素材库失败: {e}"))?;
  check_directory(root)?;
  for name in ["index.sqlite3", "index.sqlite3-wal", "index.sqlite3-shm", "index.sqlite3-journal"] {
    if root.join(name).is_symlink() { return Err("无效的素材索引".into()); }
  }
  let db = Connection::open(db_path(root)).map_err(|e| format!("打开本地素材索引失败: {e}"))?;
  db.execute_batch(
    "PRAGMA journal_mode=WAL;
     CREATE TABLE IF NOT EXISTS assets (
       id TEXT PRIMARY KEY NOT NULL,
       source_key TEXT NOT NULL UNIQUE,
       name TEXT NOT NULL,
       file_name TEXT NOT NULL,
       mime_type TEXT NOT NULL,
       size_bytes INTEGER NOT NULL,
       sha256 TEXT NOT NULL,
       archived_at_ms INTEGER NOT NULL,
       provider_id TEXT,
       account_uuid TEXT,
       source_kind TEXT NOT NULL,
       source_id TEXT NOT NULL,
       source_message_id TEXT NOT NULL,
       task_id TEXT
     );",
  )
  .map_err(|e| format!("初始化本地素材索引失败: {e}"))?;
  if db.prepare("SELECT task_id FROM assets LIMIT 0").is_err() {
    db.execute("ALTER TABLE assets ADD COLUMN task_id TEXT", []).map_err(|_| "更新素材索引失败")?;
  }
  Ok(db)
}

fn safe_name(raw: &str) -> String {
  let raw = if raw.contains("://") { raw.split(['?', '#']).next().unwrap_or("") } else { raw };
  let basename = raw.replace('\\', "/");
  let basename = basename.rsplit('/').next().unwrap_or("").trim();
  let clean: String = basename
    .chars()
    .map(|c| if c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { '_' } else { c })
    .take(240)
    .collect();
  if clean.is_empty() { "asset.bin".to_string() } else { clean }
}

fn safe_extension(name: &str) -> Option<String> {
  Path::new(name)
    .extension()
    .and_then(|value| value.to_str())
    .filter(|value| !value.is_empty() && value.len() <= 10 && value.bytes().all(|b| b.is_ascii_alphanumeric()))
    .map(str::to_ascii_lowercase)
}

fn source_key(source: &ArchiveSource) -> Result<String, String> {
  serde_json::to_string(&(
    &source.source_kind,
    &source.source_id,
    &source.source_message_id,
    &source.provider_id,
    &source.account_uuid,
    &source.cache_file,
  ))
  .map_err(|e| format!("生成素材来源标识失败: {e}"))
}

fn check_directory(dir: &Path) -> Result<(), String> {
  let meta = fs::symlink_metadata(dir).map_err(|_| "本地目录不可用")?;
  #[cfg(windows)]
  {
    use std::os::windows::fs::MetadataExt;
    // Windows junctions are reparse points but need not be symbolic links.
    if meta.file_attributes() & 0x400 != 0 { return Err("无效的本地目录".into()); }
  }
  if !meta.is_dir() { return Err("无效的本地目录".into()); }
  Ok(())
}

fn asset_row(row: &rusqlite::Row<'_>, files: &Path) -> rusqlite::Result<ArchivedAsset> {
  let file_name: String = row.get("file_name")?;
  Ok(ArchivedAsset {
    id: row.get("id")?, name: row.get("name")?, path: files.join(file_name).to_string_lossy().into_owned(),
    mime_type: row.get("mime_type")?, size_bytes: row.get("size_bytes")?, sha256: row.get("sha256")?,
    archived_at_ms: row.get("archived_at_ms")?, provider_id: row.get("provider_id")?,
    account_uuid: row.get("account_uuid")?, source_kind: row.get("source_kind")?,
    source_id: row.get("source_id")?, source_message_id: row.get("source_message_id")?, task_id: row.get("task_id")?,
  })
}

fn existing(tx: &rusqlite::Transaction<'_>, key: &str, files: &Path) -> Result<Option<ArchivedAsset>, String> {
  let asset = tx.query_row("SELECT * FROM assets WHERE source_key=?1", [key], |row| asset_row(row, files))
    .optional().map_err(|_| "查询素材归档记录失败")?;
  Ok(asset.filter(|a| fs::symlink_metadata(&a.path).is_ok_and(|m| m.is_file() && m.len() == a.size_bytes)))
}

fn copy_and_hash(source: &Path, target: &Path) -> Result<(u64, String), String> {
  let mut input = File::open(source).map_err(|e| format!("打开原始附件失败: {e}"))?;
  let mut output = OpenOptions::new()
    .write(true)
    .create_new(true)
    .open(target)
    .map_err(|e| format!("创建归档文件失败: {e}"))?;
  let result = (|| {
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
      let count = input.read(&mut buffer).map_err(|e| format!("读取原始附件失败: {e}"))?;
      if count == 0 { break; }
      output.write_all(&buffer[..count]).map_err(|e| format!("写入归档文件失败: {e}"))?;
      hash.update(&buffer[..count]);
      size = size.saturating_add(count as u64);
    }
    output.sync_all().map_err(|e| format!("同步归档文件失败: {e}"))?;
    Ok((size, format!("{:x}", hash.finalize())))
  })();
  if result.is_err() { let _ = fs::remove_file(target); }
  result
}

fn now_ms() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .unwrap_or_default()
    .as_millis() as u64
}

pub fn archive(root: &Path, source_path: &Path, source: &ArchiveSource) -> Result<ArchivedAsset, String> {
  let name = safe_name(&source.original_name);
  let files = root.join("files");
  let mut db = connect(root)?;
  fs::create_dir_all(&files).map_err(|e| format!("创建归档目录失败: {e}"))?;
  check_directory(&files)?;
  let tx = db
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|e| format!("锁定本地素材索引失败: {e}"))?;
  let key = source_key(source)?;
  if let Some(asset) = existing(&tx, &key, &files)? {
    tx.commit().map_err(|e| format!("确认素材归档记录失败: {e}"))?;
    return Ok(asset);
  }

  // A retry after cache eviction can still return the original above.
  check_directory(source_path.parent().ok_or("无效的缓存目录")?)?;
  if !fs::symlink_metadata(source_path).is_ok_and(|m| m.is_file()) { return Err("缓存附件不可用".into()); }
  let id = Uuid::new_v4().simple().to_string();
  let ext = safe_extension(&name).or_else(|| safe_extension(&source.cache_file));
  let file_name = format!("{id}.{}", ext.filter(|s| can_open(s)).as_deref().unwrap_or("bin"));
  let path = files.join(&file_name);
  let (size_bytes, sha256) = copy_and_hash(source_path, &path)?;
  let archived_at_ms = now_ms();
  let insert = tx.execute(
    "INSERT INTO assets(id,source_key,name,file_name,mime_type,size_bytes,sha256,archived_at_ms,provider_id,account_uuid,source_kind,source_id,source_message_id,task_id)
     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
     ON CONFLICT(source_key) DO UPDATE SET id=excluded.id,name=excluded.name,file_name=excluded.file_name,mime_type=excluded.mime_type,
       size_bytes=excluded.size_bytes,sha256=excluded.sha256,archived_at_ms=excluded.archived_at_ms,
       provider_id=excluded.provider_id,account_uuid=excluded.account_uuid,source_kind=excluded.source_kind,
       source_id=excluded.source_id,source_message_id=excluded.source_message_id,task_id=excluded.task_id",
    params![id, key, name, file_name, source.mime_type, size_bytes, sha256, archived_at_ms,
      source.provider_id, source.account_uuid, source.source_kind, source.source_id, source.source_message_id, source.task_id],
  );
  if let Err(error) = insert {
    let _ = fs::remove_file(&path);
    return Err(format!("记录素材归档失败: {error}"));
  }
  if let Err(error) = tx.commit() {
    let _ = fs::remove_file(&path);
    return Err(format!("提交素材归档失败: {error}"));
  }
  Ok(ArchivedAsset {
    id, name, path: path.to_string_lossy().into_owned(), mime_type: source.mime_type.clone(), size_bytes, sha256, archived_at_ms,
    provider_id: source.provider_id.clone(), account_uuid: source.account_uuid.clone(), source_kind: source.source_kind.clone(),
    source_id: source.source_id.clone(), source_message_id: source.source_message_id.clone(), task_id: source.task_id.clone(),
  })
}

fn can_open(ext: &str) -> bool {
  // Never pass arbitrary chat-supplied extensions to the OS shell.
  matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif" | "heic" | "heif" | "ico"
    | "mp4" | "m4v" | "webm" | "mov" | "mkv" | "avi" | "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" | "opus"
    | "txt" | "md" | "pdf" | "docx" | "xlsx" | "pptx" | "csv" | "tsv" | "json" | "log")
}

fn open_path(library: &Path, id: &str) -> Result<PathBuf, String> {
  if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) { return Err("无效的归档编号".into()); }
  let db = connect(library)?;
  let (file, size): (String, u64) = db.query_row("SELECT file_name,size_bytes FROM assets WHERE id=?1", [id],
    |row| Ok((row.get(0)?, row.get(1)?))).map_err(|_| "未找到归档记录")?;
  let ext = safe_extension(&file).ok_or("不支持直接打开此文件类型")?;
  if !can_open(&ext) || file != format!("{id}.{ext}") { return Err("不支持直接打开此文件类型".into()); }
  let files = library.join("files");
  check_directory(&files)?;
  let path = files.join(file);
  if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == size) {
    return Err("归档文件丢失或已损坏".into());
  }
  Ok(path)
}

fn valid_cache_file(file: &str) -> bool {
  // Windows device names still refer to devices when followed by an extension.
  let stem = file.split('.').next().unwrap_or_default().to_ascii_uppercase();
  !stem.is_empty() && !matches!(stem.as_str(), "NUL" | "CON" | "PRN" | "AUX")
    && !((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit())
    && !file.ends_with('.') && !file.contains("..")
    && file.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

pub fn handle(root: &Path, action: &str, args: Value) -> Result<Value, String> {
  let library = root.join("asset_library");
  match action {
    "asset_archive" => {
      let source: ArchiveSource = serde_json::from_value(args).map_err(|_| "无效的附件信息")?;
      let file = &source.cache_file;
      if !matches!(source.source_kind.as_str(), "direct" | "group")
        || source.source_id.trim().is_empty() || source.source_message_id.trim().is_empty()
        || !valid_cache_file(file) {
        return Err("无效的附件来源".into());
      }
      let path = root.join("media_cache").join(file);
      let asset = archive(&library, &path, &source)?;
      serde_json::to_value(asset).map_err(|_| "读取归档结果失败".into())
    }
    "asset_list" => {
      let db = connect(&library)?;
      let files = library.join("files");
      let mut stmt = db.prepare("SELECT * FROM assets ORDER BY archived_at_ms DESC, rowid DESC")
        .map_err(|_| "读取归档列表失败")?;
      let rows = stmt.query_map([], |row| asset_row(row, &files)).map_err(|_| "读取归档列表失败")?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(|_| "读取归档列表失败")?;
      serde_json::to_value(rows).map_err(|_| "读取归档列表失败".into())
    }
    "asset_open" => {
      let path = open_path(&library, args["id"].as_str().ok_or("缺少归档编号")?)?;
      #[cfg(not(any(target_os = "android", target_os = "ios")))]
      {
        open::that(path).map_err(|_| "无法打开归档文件")?;
        Ok(Value::Null)
      }
      #[cfg(any(target_os = "android", target_os = "ios"))]
      { let _ = path; Err("请在桌面端打开归档".into()) }
    }
    _ => Err("未知归档操作".into()),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn request() -> Value {
    json!({"originalName":"same.png", "mimeType":"image/png", "cacheFile":"test.png",
      "providerId":"muse", "accountUuid":"fake-account", "sourceKind":"direct",
      "sourceId":"muse:fake-account:topic-a", "sourceMessageId":"msg-a"})
  }

  #[test]
  fn list_and_reopen_after_cache_clear_without_disclosing_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("media_cache");
    fs::create_dir(&cache).unwrap();
    fs::write(cache.join("test.png"), b"first").unwrap();
    let first = handle(root, "asset_archive", request()).unwrap();
    let mut group = request();
    group["sourceKind"] = json!("group");
    group["sourceId"] = json!("g1");
    group["taskId"] = json!("fake-task");
    fs::write(cache.join("test.png"), b"second").unwrap();
    let second = handle(root, "asset_archive", group).unwrap();
    fs::remove_file(cache.join("test.png")).unwrap();
    fs::remove_dir(cache).unwrap();
    assert_ne!(first["id"], second["id"]);
    assert_eq!(first["name"], second["name"]);
    assert_eq!(second["taskId"], "fake-task");
    assert_eq!(handle(root, "asset_archive", request()).unwrap(), first);
    let list = handle(root, "asset_list", json!({})).unwrap();
    assert_eq!(list, json!([second, first]));
    for (asset, expected) in [(&first, "first"), (&second, "second")] {
      for field in ["path", "fileName", "cacheFile", "sha256", "sourceKey"] {
        assert!(asset.get(field).is_none());
      }
      let path = open_path(&root.join("asset_library"), asset["id"].as_str().unwrap()).unwrap();
      assert_eq!(fs::read_to_string(path).unwrap(), expected);
    }
  }

  #[test]
  fn retry_after_storage_failure_and_reject_untrusted_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("media_cache")).unwrap();
    fs::write(root.join("media_cache/test.png"), b"fake").unwrap();
    fs::write(root.join("secret"), b"private").unwrap();
    for bad in ["../secret", "..\\secret", "D:secret", "test.png:secret", ".hidden", "NUL.txt", "com1.mp4"] {
      assert!(!valid_cache_file(bad));
      let mut args = request();
      args["cacheFile"] = json!(bad);
      assert!(handle(root, "asset_archive", args).is_err());
    }
    let library = root.join("asset_library");
    fs::create_dir_all(&library).unwrap();
    fs::write(library.join("files"), b"blocked").unwrap();
    assert!(handle(root, "asset_archive", request()).is_err());
    assert_eq!(handle(root, "asset_list", json!({})).unwrap(), json!([]));
    fs::remove_file(library.join("files")).unwrap();
    let mut args = request();
    args["originalName"] = json!(r"C:\private\test.cmd");
    let asset = handle(root, "asset_archive", args).unwrap();
    assert_eq!(asset["name"], "test.cmd");
    assert!(open_path(&library, asset["id"].as_str().unwrap()).is_err());
    assert!(handle(root, "asset_open", json!({"id":"../secret"})).is_err());
    assert!(handle(root, "asset_open", json!({"path":"../secret"})).is_err());
  }

  fn source(message: &str, name: &str) -> ArchiveSource {
    ArchiveSource {
      original_name: name.into(), mime_type: "application/octet-stream".into(),
      provider_id: Some("muse".into()), account_uuid: Some("fake-account".into()),
      source_kind: "direct".into(), source_id: "muse:fake-account:topic-a".into(),
      source_message_id: message.into(), cache_file: "same-cache.bin".into(), task_id: None,
    }
  }

  #[test]
  fn archive_is_durable_and_idempotent_for_the_same_message() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("cache.bin");
    fs::write(&cache, b"first file").unwrap();
    let first = archive(&dir.path().join("library"), &cache, &source("msg-1", "render.png")).unwrap();
    let second = archive(&dir.path().join("library"), &cache, &source("msg-1", "render.png")).unwrap();
    assert_eq!(first.id, second.id);
    assert_eq!(fs::read(&second.path).unwrap(), b"first file");
    assert_eq!(second.sha256, format!("{:x}", Sha256::digest(b"first file")));
  }

  #[test]
  fn identical_names_from_distinct_messages_keep_separate_originals() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("cache.bin");
    let root = dir.path().join("library");
    fs::write(&cache, b"first").unwrap();
    let first = archive(&root, &cache, &source("msg-1", "same.png")).unwrap();
    fs::write(&cache, b"second").unwrap();
    let second = archive(&root, &cache, &source("msg-2", "same.png")).unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(first.name, second.name);
    assert_eq!(fs::read(first.path).unwrap(), b"first");
    assert_eq!(fs::read(second.path).unwrap(), b"second");
  }

  #[test]
  fn failed_copy_creates_no_index_entry_and_can_be_retried() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("library");
    assert!(archive(&root, &dir.path().join("missing"), &source("msg-1", "same.png")).is_err());
    let cache = dir.path().join("cache.bin");
    fs::write(&cache, b"retried").unwrap();
    let saved = archive(&root, &cache, &source("msg-1", "same.png")).unwrap();
    assert_eq!(fs::read(saved.path).unwrap(), b"retried");
  }
}
