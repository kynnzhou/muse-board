use base64::{engine::general_purpose::STANDARD, Engine};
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
  pub favorite: bool,
  pub trashed_at_ms: Option<u64>,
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
       task_id TEXT,
       favorite INTEGER NOT NULL DEFAULT 0,
       trashed_at_ms INTEGER
     );",
  )
  .map_err(|e| format!("初始化本地素材索引失败: {e}"))?;
  if db.prepare("SELECT task_id,favorite,trashed_at_ms FROM assets LIMIT 0").is_err() {
    // Studio and the library can be the first readers after an upgrade.
    db.execute_batch("BEGIN IMMEDIATE").map_err(|_| "锁定素材索引失败")?;
    for (column, definition) in [("task_id", "TEXT"), ("favorite", "INTEGER NOT NULL DEFAULT 0"), ("trashed_at_ms", "INTEGER")] {
      if db.prepare(&format!("SELECT {column} FROM assets LIMIT 0")).is_err() {
        db.execute(&format!("ALTER TABLE assets ADD COLUMN {column} {definition}"), []).map_err(|_| "更新素材索引失败")?;
      }
    }
    db.execute_batch("COMMIT").map_err(|_| "提交素材索引失败")?;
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
    favorite: row.get("favorite")?, trashed_at_ms: row.get("trashed_at_ms")?,
  })
}

fn existing(tx: &rusqlite::Transaction<'_>, key: &str, files: &Path) -> Result<Option<ArchivedAsset>, String> {
  let asset = tx.query_row("SELECT * FROM assets WHERE source_key=?1", [key], |row| asset_row(row, files))
    .optional().map_err(|_| "查询素材归档记录失败")?;
  if asset.as_ref().is_some_and(|a| a.trashed_at_ms.is_some()) { return Err("请先从回收站恢复此素材".into()); }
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
    verify(root, &asset)?;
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
  let insert = tx.query_row(
    "INSERT INTO assets(id,source_key,name,file_name,mime_type,size_bytes,sha256,archived_at_ms,provider_id,account_uuid,source_kind,source_id,source_message_id,task_id)
     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
     ON CONFLICT(source_key) DO UPDATE SET id=excluded.id,name=excluded.name,file_name=excluded.file_name,mime_type=excluded.mime_type,
       size_bytes=excluded.size_bytes,sha256=excluded.sha256,archived_at_ms=excluded.archived_at_ms,
       provider_id=excluded.provider_id,account_uuid=excluded.account_uuid,source_kind=excluded.source_kind,
       source_id=excluded.source_id,source_message_id=excluded.source_message_id,task_id=excluded.task_id RETURNING *",
    params![id, key, name, file_name, source.mime_type, size_bytes, sha256, archived_at_ms,
      source.provider_id, source.account_uuid, source.source_kind, source.source_id, source.source_message_id, source.task_id],
    |row| asset_row(row, &files),
  );
  let saved = insert.map_err(|error| {
    let _ = fs::remove_file(&path);
    format!("记录素材归档失败: {error}")
  })?;
  if let Err(error) = tx.commit() {
    let _ = fs::remove_file(&path);
    return Err(format!("提交素材归档失败: {error}"));
  }
  Ok(saved)
}

fn can_open(ext: &str) -> bool {
  // Never pass arbitrary chat-supplied extensions to the OS shell.
  matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif" | "heic" | "heif" | "ico"
    | "mp4" | "m4v" | "webm" | "mov" | "mkv" | "avi" | "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" | "opus"
    | "txt" | "md" | "pdf" | "docx" | "xlsx" | "pptx" | "csv" | "tsv" | "json" | "log")
}

fn checked_path(library: &Path, asset: &ArchivedAsset) -> Result<PathBuf, String> {
  let id = &asset.id;
  if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) { return Err("无效的归档编号".into()); }
  let files = library.join("files");
  check_directory(&files)?;
  let ext = safe_extension(&asset.path).ok_or("无效的归档文件")?;
  let path = files.join(format!("{id}.{ext}"));
  if path.to_string_lossy() != asset.path || !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == asset.size_bytes) {
    return Err("归档文件丢失或已损坏".into());
  }
  Ok(path)
}

fn active_asset(library: &Path, id: &str) -> Result<ArchivedAsset, String> {
  connect(library)?.query_row("SELECT * FROM assets WHERE id=?1 AND trashed_at_ms IS NULL", [id],
    |row| asset_row(row, &library.join("files"))).map_err(|_| "未找到可用的归档记录".into())
}

// Polling job metadata must not hash the full video on every refresh.
pub(crate) fn metadata_path(library: &Path, id: &str) -> Result<PathBuf, String> {
  checked_path(library, &active_asset(library, id)?)
}

pub fn open_path(library: &Path, id: &str) -> Result<PathBuf, String> {
  let asset = active_asset(library, id)?;
  if !safe_extension(&asset.path).is_some_and(|ext| can_open(&ext)) { return Err("不支持直接打开此文件类型".into()); }
  verify(library, &asset)
}

fn verify(library: &Path, asset: &ArchivedAsset) -> Result<PathBuf, String> {
  let path = checked_path(library, asset)?;
  let mut file = File::open(&path).map_err(|e| e.to_string())?;
  let mut digest = Sha256::new();
  std::io::copy(&mut file, &mut digest).map_err(|e| e.to_string())?;
  if format!("{:x}", digest.finalize()) != asset.sha256 { return Err("原件校验失败".into()); }
  Ok(path)
}

pub(crate) fn verified_path(library: &Path, id: &str) -> Result<PathBuf, String> {
  verify(library, &active_asset(library, id)?)
}

pub fn valid_cache_file(file: &str) -> bool {
  // Windows device names still refer to devices when followed by an extension.
  let stem = file.split('.').next().unwrap_or_default().to_ascii_uppercase();
  !stem.is_empty() && !matches!(stem.as_str(), "NUL" | "CON" | "PRN" | "AUX")
    && !((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit())
    && !file.ends_with('.') && !file.contains("..")
    && file.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

fn export_copy(root: &Path, library: &Path, id: &str) -> Result<PathBuf, String> {
  let asset = active_asset(library, id)?;
  let source = checked_path(library, &asset)?;
  let dir = root.join("asset_exports");
  fs::create_dir_all(&dir).map_err(|_| "无法创建导出目录")?;
  check_directory(&dir)?;
  // Use the stored extension so exporting a script never restores an executable suffix.
  let ext = safe_extension(&asset.path).filter(|e| can_open(e)).unwrap_or_else(|| "bin".into());
  let name = safe_name(&asset.name);
  let stem: String = Path::new(&name).file_stem().unwrap_or_default().to_string_lossy().chars()
    .map(|c| if c.is_alphanumeric() || "-_ ".contains(c) { c } else { '_' }).take(48).collect();
  let path = dir.join(format!("{}-{}.{}", stem.trim(), Uuid::new_v4().simple(), ext));
  let (size, hash) = copy_and_hash(&source, &path)?;
  if size != asset.size_bytes || hash != asset.sha256 {
    let _ = fs::remove_file(path);
    return Err("原件已变化，导出已取消".into());
  }
  Ok(path)
}

// A library refresh must never poll, submit or change a Studio task. Read only display fields.
fn studio_details(root: &Path, rows: &mut [Value]) {
  let keys: Vec<Value> = rows.iter().enumerate().filter(|(_, r)| r["sourceKind"] == "studio")
    .map(|(i, r)| serde_json::json!([i, r["taskId"].as_str(), r["accountUuid"].as_str(), r["sourceMessageId"].as_str()])).collect();
  if keys.is_empty() { return; }
  let path = root.join("board-work.sqlite3");
  if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) { return; }
  let Ok(db) = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else { return; };
  let Ok(mut stmt) = db.prepare(
    "SELECT json_extract(wanted.value,'$[0]'),json_object('batchId',json_extract(body,'$.batchId'),'project',json_extract(body,'$.project'),
       'extendId',json_extract(body,'$.extendId'),'referenceIds',json_extract(body,'$.referenceIds'),
       'employeeName',json_extract(body,'$.employeeName'),'employeeId',json_extract(body,'$.employeeId'),
       'versionOf',json_extract(body,'$.parentId'),'studioProtocol',json_extract(body,'$.studioProtocol'),
       'prompt',CASE WHEN json_extract(body,'$.caller')='board' AND json_extract(body,'$.kind') IN ('image','video') THEN json_extract(body,'$.prompt') END)
     FROM json_each(?1) wanted JOIN work ON work.id=json_extract(wanted.value,'$[1]')
     WHERE CASE WHEN json_valid(body) THEN
       json_extract(body,'$.accountId')=json_extract(wanted.value,'$[2]')
       AND json_extract(body,'$.messageId')=json_extract(wanted.value,'$[3]') ELSE 0 END"
  ) else { return; };
  // One read transaction avoids a filesystem round trip for every displayed asset.
  let Ok(records) = stmt.query_map([Value::Array(keys).to_string()],
    |r| Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?))) else { return; };
  for result in records {
    let Ok((index, raw)) = result else { continue; };
    if let Ok(Value::Object(fields)) = serde_json::from_str(&raw) {
      if let Some(record) = rows.get_mut(index).and_then(Value::as_object_mut) { record.extend(fields); }
    }
  }
}

// Decode in the blocking archive worker. A small compressed file can still
// expand into a very large bitmap, so cap the decoder independently of file size.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn thumbnail(bytes: &[u8]) -> Result<Value, String> {
  use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
  use std::io::Cursor;
  let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|_| "无法读取图片")?;
  if !matches!(reader.format(), Some(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP | ImageFormat::Gif)) {
    return Err("无法读取图片".into());
  }
  let mut limits = Limits::default();
  limits.max_image_width = Some(16384);
  limits.max_image_height = Some(16384);
  limits.max_alloc = Some(128 * 1024 * 1024);
  reader.limits(limits);
  let mut decoder = reader.into_decoder().map_err(|_| "无法生成缩略图")?;
  let orientation = decoder.orientation().ok();
  let mut image = image::DynamicImage::from_decoder(decoder).map_err(|_| "无法生成缩略图")?;
  if let Some(orientation) = orientation { image.apply_orientation(orientation); }
  let mut output = Cursor::new(Vec::new());
  if image.width().max(image.height()) > 512 { image = image.thumbnail(512, 512); }
  image.write_to(&mut output, ImageFormat::Png).map_err(|_| "无法生成缩略图")?;
  Ok(Value::String(format!("data:image/png;base64,{}", STANDARD.encode(output.into_inner()))))
}

pub fn handle(root: &Path, action: &str, args: Value) -> Result<Value, String> {
  let library = root.join("asset_library");
  let id = args["id"].as_str().ok_or("缺少归档编号");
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
    "asset_list" | "asset_rescan" => {
      let db = connect(&library)?;
      let files = library.join("files");
      let trashed = args["trashed"].as_bool().unwrap_or(false);
      let mut stmt = db.prepare("SELECT * FROM assets WHERE ?2 OR (trashed_at_ms IS NOT NULL)=?1
        ORDER BY coalesce(trashed_at_ms,archived_at_ms) DESC, rowid DESC")
        .map_err(|_| "读取归档列表失败")?;
      let rows = stmt.query_map([trashed, args["includeTrashed"] == true], |row| asset_row(row, &files)).map_err(|_| "读取归档列表失败")?;
      let mut result = Vec::new();
      for row in rows {
        let asset = row.map_err(|_| "读取归档记录失败")?;
        let mut entry = serde_json::to_value(&asset).map_err(|_| "读取归档记录失败")?;
        if action == "asset_rescan" { entry["missing"] = Value::Bool(verify(&library, &asset).is_err()); }
        result.push(entry);
      }
      if args["details"] == true { studio_details(root, &mut result); }
      Ok(Value::Array(result))
    }
    "asset_trash" | "asset_restore" | "asset_favorite" => {
      let db = connect(&library)?;
      let changed = match action {
        "asset_trash" => db.execute("UPDATE assets SET trashed_at_ms=coalesce(trashed_at_ms,?2) WHERE id=?1", params![id?, now_ms()]),
        "asset_restore" => db.execute("UPDATE assets SET trashed_at_ms=NULL WHERE id=?1", [id?]),
        _ => db.execute("UPDATE assets SET favorite=?2 WHERE id=?1 AND trashed_at_ms IS NULL",
          params![id?, args["value"].as_bool().ok_or("缺少收藏状态")?]),
      }.map_err(|_| "更新素材失败")?;
      if changed == 0 { return Err("未找到归档记录".into()); }
      Ok(Value::Null)
    }
    "asset_export" => {
      export_copy(root, &library, id?)?;
      Ok(Value::Null)
    }
    "asset_reveal" | "asset_reveal_export" => {
      let path = if action == "asset_reveal" {
        checked_path(&library, &active_asset(&library, id?)?)?
      } else {
        let dir = root.join("asset_exports");
        fs::create_dir_all(&dir).map_err(|_| "无法创建导出目录")?;
        check_directory(&dir)?;
        dir
      };
      #[cfg(not(any(target_os = "android", target_os = "ios")))]
      if action == "asset_reveal" { crate::platform::reveal_path_in_file_manager(&path)?; }
      else { open::that(path).map_err(|_| "打开导出目录失败")?; }
      #[cfg(any(target_os = "android", target_os = "ios"))]
      { let _ = path; return Err("请在桌面端定位".into()); }
      Ok(Value::Null)
    }
    "asset_preview" => {
      let path = open_path(&library, id?)?;
      let mime = match safe_extension(&path.to_string_lossy()).as_deref() {
        Some("jpg" | "jpeg") => "image/jpeg", Some("png") => "image/png", Some("webp") => "image/webp",
        Some("gif") => "image/gif", Some("mp4") => "video/mp4", Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg", Some("wav") => "audio/wav", _ => return Err("请直接打开原件".into()),
      };
      const LIMIT: u64 = 20 * 1024 * 1024;
      let mut bytes = Vec::new();
      File::open(path).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes)).map_err(|_| "无法读取原件")?;
      if bytes.len() as u64 > LIMIT { return Err("请直接打开原件".into()); }
      #[cfg(not(any(target_os = "android", target_os = "ios")))]
      if args["thumbnail"] == true && mime.starts_with("image/") { return thumbnail(&bytes); }
      Ok(Value::String(format!("data:{mime};base64,{}", STANDARD.encode(bytes))))
    }
    "asset_open" => {
      let path = open_path(&library, id?)?;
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

  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  #[test]
  fn thumbnails_are_bounded_without_changing_the_original_or_bypassing_trash() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("media_cache/test.png");
    fs::create_dir(path.parent().unwrap()).unwrap();
    image::RgbaImage::new(1200, 600).save(&path).unwrap();
    let asset = handle(root, "asset_archive", request()).unwrap();
    let args = json!({"id":asset["id"],"thumbnail":true});
    let preview = handle(root, "asset_preview", args.clone()).unwrap();
    let bytes = STANDARD.decode(preview.as_str().unwrap().split_once(',').unwrap().1).unwrap();
    let img = image::load_from_memory(&bytes).unwrap();
    assert_eq!((img.width(), img.height()), (512, 256));
    assert_eq!(handle(root, "asset_preview", json!({"id":asset["id"]})).unwrap(),
      format!("data:image/png;base64,{}", STANDARD.encode(fs::read(path).unwrap())));
    handle(root, "asset_trash", args.clone()).unwrap();
    assert!(handle(root, "asset_preview", args).is_err());
    assert!(thumbnail(b"broken").is_err());
  }

  #[test]
  fn upgrades_existing_records_and_restores_studio_access_without_moving_original() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let library = root.join("asset_library");
    let cache = root.join("media_cache");
    fs::create_dir(&cache).unwrap();
    fs::write(cache.join("test.png"), b"fake").unwrap();
    let first = handle(root, "asset_archive", request()).unwrap();
    let id = first["id"].as_str().unwrap();
    let original = open_path(&library, id).unwrap();
    connect(&library).unwrap().execute_batch(
      "ALTER TABLE assets DROP COLUMN favorite; ALTER TABLE assets DROP COLUMN trashed_at_ms;"
    ).unwrap();
    assert_eq!(handle(root, "asset_list", json!({})).unwrap()[0], first);
    handle(root, "asset_favorite", json!({"id":id,"value":true})).unwrap();
    let args = json!({"id":id});
    assert_eq!(handle(root, "asset_preview", args.clone()).unwrap(), "data:image/png;base64,ZmFrZQ==");
    for _ in 0..2 { handle(root, "asset_trash", args.clone()).unwrap(); }
    assert!(original.is_file());
    assert!(open_path(&library, id).is_err());
    assert!(handle(root, "asset_archive", request()).is_err());
    for action in ["asset_preview", "asset_export", "asset_reveal", "asset_open"] {
      assert!(handle(root, action, args.clone()).is_err());
    }
    assert_eq!(handle(root, "asset_list", json!({})).unwrap(), json!([]));
    let trash = handle(root, "asset_list", json!({"trashed":true})).unwrap();
    assert_eq!(trash, handle(root, "asset_list", json!({"includeTrashed":true})).unwrap());
    assert!(trash[0]["trashedAtMs"].is_number());
    handle(root, "asset_restore", args).unwrap();
    assert_eq!(open_path(&library, id).unwrap(), original);
    assert_eq!(handle(root, "asset_list", json!({})).unwrap()[0]["favorite"], true);
    fs::remove_file(original).unwrap();
    assert_eq!(handle(root, "asset_rescan", json!({})).unwrap()[0]["missing"], true);
  }

  #[test]
  fn exports_unique_checked_copies_without_accepting_a_destination() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let library = root.join("asset_library");
    let cache = root.join("file");
    fs::write(&cache, b"test").unwrap();
    let asset = archive(&library, &cache, &source("msg", "../../one.cmd")).unwrap();
    let args = json!({"id":asset.id,"path":"../outside"});
    for _ in 0..2 { assert!(handle(root, "asset_export", args.clone()).unwrap().is_null()); }
    let exports = root.join("asset_exports");
    assert_eq!(fs::read_dir(&exports).unwrap().count(), 2);
    for entry in fs::read_dir(&exports).unwrap() {
      let file = entry.unwrap().path();
      assert_eq!(file.extension().unwrap(), "bin");
      assert_eq!(fs::read(file).unwrap(), b"test");
    }
    fs::write(asset.path, b"oops").unwrap();
    assert!(handle(root, "asset_export", args).is_err());
    assert_eq!(fs::read_dir(exports).unwrap().count(), 2);
  }

  #[test]
  fn rescan_detects_same_size_replacement_and_keeps_task_and_favorite() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let library = root.join("asset_library");
    let path = root.join("sample.png");
    fs::write(&path, b"original").unwrap();
    let mut src = source("msg", "image.png");
    src.task_id = Some("task".into());
    let a = archive(&library, &path, &src).unwrap();
    handle(root, "asset_favorite", json!({"id":a.id,"value":true})).unwrap();
    fs::write(verified_path(&library, &a.id).unwrap(), b"modified").unwrap();
    assert!(verified_path(&library, &a.id).is_err());
    assert!(open_path(&library, &a.id).is_err());
    assert!(handle(root, "asset_preview", json!({"id":a.id})).is_err());
    assert!(archive(&library, &path, &src).is_err());
    let rows = handle(root, "asset_rescan", json!({})).unwrap();
    assert_eq!(rows[0]["missing"], true);
    assert_eq!(rows[0]["favorite"], true);
    assert_eq!(rows[0]["taskId"], "task");
  }

  #[test]
  fn studio_fields_are_scoped_to_the_source_without_exposing_task_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("file");
    fs::write(&cache, b"test").unwrap();
    let mut src = source("msg", "one.png");
    src.source_kind = "studio".into();
    src.source_id = "t".into();
    src.task_id = Some("t".into());
    archive(&root.join("asset_library"), &cache, &src).unwrap();
    let db = Connection::open(root.join("board-work.sqlite3")).unwrap();
    db.execute_batch("CREATE TABLE work(id TEXT PRIMARY KEY,body TEXT)").unwrap();
    let task = json!({"accountId":"fake-account","messageId":"msg","batchId":"batch","project":"art",
      "extendId":"older","referenceIds":["ref"],"prompt":"private","result":{"path":"private"}});
    db.execute("INSERT INTO work VALUES ('t',?1)", [task.to_string()]).unwrap();
    let list = || handle(root, "asset_list", json!({"details":true})).unwrap();
    let rows = list();
    assert_eq!(rows[0]["project"], "art");
    assert_eq!(rows[0]["referenceIds"], json!(["ref"]));
    assert_eq!(rows[0]["extendId"], "older");
    assert!(!rows.to_string().contains("private"));
    db.execute("UPDATE work SET body=json_set(body,'$.caller','board','$.kind','image','$.prompt','sky','$.employeeId','employee','$.parentId','v1')", []).unwrap();
    let related = list();
    assert_eq!(related[0]["prompt"], "sky");
    assert_eq!(related[0]["employeeId"], "employee");
    assert_eq!(related[0]["versionOf"], "v1");
    assert!(!related.to_string().contains("private"));
    db.execute("UPDATE work SET body=json_set(body,'$.accountId','other')", []).unwrap();
    assert!(list()[0]["project"].is_null());
  }

  #[test]
  fn studio_details_batch_keeps_order_duplicates_and_source_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join("board-work.sqlite3")).unwrap();
    db.execute_batch("CREATE TABLE work(id TEXT PRIMARY KEY,body TEXT)").unwrap();
    let mut rows = Vec::new();
    for i in 0..64 {
      let id = format!("task-{i}");
      let body = json!({"accountId":"account","messageId":id,"project":id,"caller":"board","kind":"image","prompt":"sky"});
      db.execute("INSERT INTO work VALUES (?1,?2)", params![id, body.to_string()]).unwrap();
      rows.push(json!({"sourceKind":"studio","taskId":id,"accountUuid":"account","sourceMessageId":id}));
    }
    rows.insert(1, rows[0].clone());
    rows[2]["accountUuid"] = json!("other");
    rows[3]["sourceMessageId"] = json!("other");
    rows[4]["sourceKind"] = json!("direct");
    db.execute("UPDATE work SET body='broken' WHERE id='task-4'", []).unwrap();
    let original = rows.clone();
    studio_details(dir.path(), &mut rows);
    assert_eq!(rows.len(), original.len());
    for (i, row) in rows.iter().enumerate() {
      assert_eq!(row["taskId"], original[i]["taskId"]);
      if (2..=5).contains(&i) {
        assert_eq!(row, &original[i]);
      } else {
        assert_eq!(row["project"], row["taskId"]);
        assert_eq!(row["prompt"], "sky");
      }
    }
    db.execute_batch("DROP TABLE work").unwrap();
    let mut unchanged = original.clone();
    studio_details(dir.path(), &mut unchanged);
    assert_eq!(unchanged, original);
  }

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
