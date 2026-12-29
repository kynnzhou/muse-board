//! Local employee records and portable Muse4AI backups. Remote I/O belongs to the caller.
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

type Checked<T> = Result<T, Box<dyn std::error::Error>>;
type Files = BTreeMap<String, String>;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum SwapMode {
  #[default]
  Merge,
  Clean,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Employee {
  id: String,
  name: String,
  handle: String,
  description: String,
  avatar: u32,
  account_id: Option<String>,
  files: Files,
  #[serde(default)]
  binary_files: Files,
  revision: i64,
  updated_at: i64,
  auto_swap: bool,
  #[serde(default)]
  swap_mode: SwapMode,
  #[serde(default)]
  sync_enabled: bool,
  #[serde(default)]
  auto_targets: Vec<String>,
}

fn connect(root: &Path) -> Checked<Connection> {
  std::fs::create_dir_all(root)?;
  let db = Connection::open(root.join("employees.sqlite3"))?;
  db.execute_batch(
    "PRAGMA foreign_keys=ON;
     CREATE TABLE IF NOT EXISTS employees (
       id TEXT PRIMARY KEY NOT NULL,
       name_key TEXT NOT NULL UNIQUE,
       handle TEXT NOT NULL UNIQUE,
       account_id TEXT UNIQUE,
       profile TEXT NOT NULL
     );
     CREATE TABLE IF NOT EXISTS snapshots (
       id TEXT PRIMARY KEY NOT NULL,
       employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
       revision INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       action TEXT NOT NULL,
       account_id TEXT,
       profile TEXT NOT NULL,
       UNIQUE(employee_id, revision)
     );",
  )?;
  Ok(db)
}

fn required<'a>(args: &'a Value, key: &str) -> Checked<&'a str> {
  args[key]
    .as_str()
    .ok_or_else(|| format!("缺少或无效的参数 {key}").into())
}

fn account_id(id: &str) -> Checked<&str> {
  if id.trim().is_empty() || id.contains(char::is_control) {
    return Err("账号 ID 无效".into());
  }
  Ok(id.trim())
}

fn account(args: &Value) -> Checked<Option<String>> {
  match args.get("accountId") {
    Some(Value::Null) => Ok(None),
    Some(Value::String(id)) => Ok(Some(account_id(id)?.to_owned())),
    _ => Err("请选择账号，解绑请明确传入 null".into()),
  }
}

fn valid_handle(s: &str) -> bool {
  (2..=40).contains(&s.len())
    && !s.starts_with('-')
    && !s.ends_with('-')
    && s
      .bytes()
      .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn normalize_name(s: &str) -> Checked<String> {
  let name = s.split_whitespace().collect::<Vec<_>>().join(" ");
  if name.is_empty() || name.chars().count() > 60 || name.contains(char::is_control) {
    return Err("员工姓名需为 1 至 60 个字符".into());
  }
  Ok(name)
}

fn swap_mode(value: &Value) -> Checked<SwapMode> {
  match value.as_str() {
    Some("merge") => Ok(SwapMode::Merge),
    Some("clean") => Ok(SwapMode::Clean),
    _ => Err("换绑模式应为 merge 或 clean".into()),
  }
}

fn edit(e: &mut Employee, args: &mut Value) -> Checked<()> {
  if args.get("name").is_some() {
    e.name = normalize_name(required(args, "name")?)?;
  }
  if args.get("handle").is_some() {
    e.handle = required(args, "handle")?.trim().to_ascii_lowercase();
  }
  if args.get("description").is_some() {
    e.description = required(args, "description")?.trim().to_owned();
  }
  if let Some(avatar) = args.get_mut("avatar") {
    e.avatar = serde_json::from_value(avatar.take())?;
  }
  if let Some(mode) = args.get("swapMode") {
    e.swap_mode = swap_mode(mode)?;
  }
  // Each map is replaced independently so text-only clients keep existing skill assets.
  if let Some(binary) = args.get_mut("binaryFiles") {
    e.binary_files = serde_json::from_value(binary.take())?;
  }
  if let Some(files) = args.get_mut("files") {
    let next: Files = serde_json::from_value(files.take())?;
    if e.revision > 0
      && ["config/home.yaml", "config/skills.yaml"]
        .iter()
        .any(|path| next.get(*path) != e.files.get(*path))
    {
      return Err("设置文件仅供备份，不能编辑或移除".into());
    }
    e.files = next;
  }
  Ok(())
}

fn load(db: &Connection, id: &str, snapshot: Option<&str>) -> Checked<Employee> {
  let raw: String = match snapshot {
    Some(sid) => db
      .query_row(
        "SELECT profile FROM snapshots WHERE employee_id=?1 AND id=?2",
        [id, sid],
        |r| r.get(0),
      )
      .optional()?
      .ok_or("找不到该员工的快照")?,
    None => db
      .query_row("SELECT profile FROM employees WHERE id=?1", [id], |r| {
        r.get(0)
      })
      .optional()?
      .ok_or("员工不存在")?,
  };
  Ok(serde_json::from_str(&raw)?)
}

// List and history return JSON directly. Supply typed defaults without rewriting old records
// or copying large attachments through a second serialization.
fn profile_json(raw: &str) -> Checked<Value> {
  let mut value: Value = serde_json::from_str(raw)?;
  let obj = value.as_object_mut().ok_or("员工档案格式无效")?;
  obj.entry("binaryFiles").or_insert_with(|| json!({}));
  obj
    .entry("swapMode")
    .or_insert_with(|| json!(SwapMode::default()));
  obj.entry("syncEnabled").or_insert(Value::Bool(false));
  obj.entry("autoTargets").or_insert_with(|| json!([]));
  Ok(value)
}

fn snapshots(db: &Connection, id: &str) -> Checked<Value> {
  let mut query = db.prepare(
    "SELECT id,created_at,profile FROM snapshots WHERE employee_id=?1 ORDER BY revision DESC",
  )?;
  let mut rows = query.query([id])?;
  let mut result = Vec::new();
  while let Some(row) = rows.next()? {
    let mut item = json!({"snapshotId":row.get::<_,String>(0)?, "createdAt":row.get::<_,i64>(1)?});
    item["employee"] = profile_json(row.get_ref(2)?.as_str()?)?;
    result.push(item);
  }
  Ok(Value::Array(result))
}

fn swap(db: &Connection, e: &mut Employee, args: &Value) -> Checked<()> {
  let target = account(args)?;
  let mode = args
    .get("mode")
    .map(swap_mode)
    .transpose()?
    .unwrap_or(e.swap_mode);
  if target == e.account_id {
    return Err("绑定账号没有变化".into());
  }
  // A reused account must never leak a previous employee's data. Clean starts with the
  // current profile alone. Only merge consults this employee's last copy at the target.
  if mode == SwapMode::Merge && target.is_some() {
    let prior: Option<String> = db
      .query_row(
        "SELECT profile FROM snapshots WHERE employee_id=?1 AND account_id=?2 ORDER BY revision DESC LIMIT 1",
        params![e.id, target],
        |r| r.get(0),
      )
      .optional()?;
    if let Some(raw) = prior {
      let prior: Employee = serde_json::from_str(&raw)?;
      for (path, text) in prior.files {
        if !path.starts_with("config/") && !e.binary_files.contains_key(&path) {
          e.files.entry(path).or_insert(text);
        }
      }
      for (path, data) in prior.binary_files {
        if !e.files.contains_key(&path) {
          e.binary_files.entry(path).or_insert(data);
        }
      }
    }
  }
  e.account_id = target;
  Ok(())
}

fn save(db: &Connection, e: &mut Employee, action: &str) -> Checked<Value> {
  if e.name.is_empty() || !valid_handle(&e.handle) {
    return Err("请填写姓名和 2 至 40 位英文数字标识，可用短横线连接".into());
  }
  if e.description.chars().count() > 280 {
    return Err("员工描述最多 280 个字符".into());
  }
  profile_bytes(e)?;
  let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
  if e.revision == 0 {
    e.id = format!("em_{}", Uuid::new_v4().simple());
  } else {
    // Copy the persisted pre-image. Revision orders writes even within the same millisecond.
    db.execute(
      "INSERT INTO snapshots(id,employee_id,revision,created_at,action,account_id,profile)
       SELECT ?1,id,?2,?3,?4,account_id,profile FROM employees WHERE id=?5",
      params![Uuid::new_v4().to_string(), e.revision, now, action, e.id],
    )?;
    db.execute(
      "DELETE FROM snapshots WHERE employee_id=?1 AND revision<=?2",
      params![e.id, e.revision - 30],
    )?;
  }
  e.revision += 1;
  e.updated_at = now;
  let result = db.execute(
    "INSERT INTO employees(id,name_key,handle,account_id,profile) VALUES(?1,?2,?3,?4,?5)
     ON CONFLICT(id) DO UPDATE SET name_key=excluded.name_key, handle=excluded.handle,
       account_id=excluded.account_id, profile=excluded.profile",
    params![
      e.id,
      e.name.to_lowercase(),
      e.handle,
      e.account_id,
      serde_json::to_string(e)?
    ],
  );
  if let Err(rusqlite::Error::SqliteFailure(_, Some(message))) = &result {
    if message.ends_with("employees.account_id") {
      return Err("该账号已绑定其他员工".into());
    }
    if message.ends_with("employees.name_key") {
      return Err("员工姓名已存在".into());
    }
    if message.ends_with("employees.handle") {
      return Err("员工标识已存在".into());
    }
  }
  result?;
  Ok(serde_json::to_value(e)?)
}

pub fn handle(root: &Path, action: &str, args: Value) -> Result<Value, String> {
  if action == "employee_commit_remote" {
    return Err("远端档案提交仅供内部同步使用".into());
  }
  checked(root, action, args, |_, _| Ok(()))
}

pub(crate) fn checked(
  root: &Path,
  action: &str,
  args: Value,
  validate: impl Fn(&str, bool) -> Result<(), String>,
) -> Result<Value, String> {
  execute(root, action, args, validate).map_err(|err| err.to_string())
}

fn execute(
  root: &Path,
  action: &str,
  mut args: Value,
  validate: impl Fn(&str, bool) -> Result<(), String>,
) -> Checked<Value> {
  if !args.is_object() {
    return Err("员工参数应为对象".into());
  }
  let mut db = connect(root)?;
  match action {
    "employee_list" => {
      let mut query = db.prepare("SELECT profile FROM employees ORDER BY rowid DESC")?;
      let mut rows = query.query([])?;
      let mut list = Vec::new();
      while let Some(row) = rows.next()? {
        list.push(profile_json(row.get_ref(0)?.as_str()?)?);
      }
      return Ok(Value::Array(list));
    }
    "employee_snapshots" => return snapshots(&db, required(&args, "id")?),
    "employee_export" => {
      let sid = args
        .get("snapshotId")
        .map(|_| required(&args, "snapshotId"))
        .transpose()?;
      let e = load(&db, required(&args, "id")?, sid)?;
      if sid.is_none()
        && args
          .get("revision")
          .is_some_and(|r| r.as_i64() != Some(e.revision))
      {
        return Err("员工档案版本冲突，请刷新后重试".into());
      }
      let at: String = db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
      })?;
      return Ok(json!({"data": export_zip(&e, at)?}));
    }
    "employee_create" => {
      let mut e = Employee::default();
      edit(&mut e, &mut args)?;
      if args.get("accountId").is_some() {
        e.account_id = account(&args)?;
        if let Some(id) = &e.account_id {
          validate(id, true)?;
        }
      }
      return save(&db, &mut e, action);
    }
    "employee_import" => {
      // Decode outside the write lock. Only name allocation and insertion need serialization.
      let mut e = import_zip(required(&args, "data")?)?;
      let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
      let name = args
        .get("name")
        .map(|_| required(&args, "name"))
        .transpose()?;
      allocate_identity(&tx, &mut e, name)?;
      let result = save(&tx, &mut e, action)?;
      tx.commit()?;
      return Ok(result);
    }
    "employee_update"
    | "employee_delete"
    | "employee_swap"
    | "employee_undo"
    | "employee_restore"
    | "employee_commit_remote" => (),
    _ => return Err("未知员工操作".into()),
  }

  // Lock before reading the revision so two windows cannot both accept the same edit.
  let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
  let mut e = load(&tx, required(&args, "id")?, None)?;
  let revision = e.revision;
  if action != "employee_update" {
    if let Some(id) = &e.account_id {
      validate(id, false)?;
    }
  }
  if args["revision"].as_i64() != Some(revision) {
    return Err("员工档案版本冲突，请刷新后重试".into());
  }
  let mut unchanged = false;
  match action {
    "employee_delete" => {
      if required(&args, "confirmName")? != e.name {
        return Err("确认姓名不匹配".into());
      }
      tx.execute("DELETE FROM employees WHERE id=?1", [&e.id])?;
      tx.commit()?;
      return Ok(Value::Bool(true));
    }
    "employee_update" => {
      if args.get("accountId").is_some() {
        return Err("请通过换绑操作更改账号".into());
      }
      if let Some(auto) = args.get("autoSwap") {
        e.auto_swap = auto.as_bool().ok_or("autoSwap 必须是布尔值")?;
      }
      if let Some(sync) = args.get("syncEnabled") {
        e.sync_enabled = sync.as_bool().ok_or("syncEnabled 必须是布尔值")?;
      }
      if let Some(targets) = args.get("autoTargets") {
        let targets = targets.as_array().ok_or("autoTargets 必须是账号 ID 数组")?;
        let mut seen = BTreeSet::new();
        e.auto_targets.clear();
        for target in targets {
          let id = account_id(target.as_str().ok_or("账号 ID 必须是字符串")?)?;
          if seen.insert(id) {
            e.auto_targets.push(id.to_owned());
          }
        }
      }
      edit(&mut e, &mut args)?;
    }
    "employee_commit_remote" => {
      // Only a complete remote read may replace backup-only settings. Missing maps must
      // fail instead of silently clearing files after a partial sync.
      let target = account(&args)?;
      let files: Files = serde_json::from_value(args["files"].take())?;
      let binary: Files = serde_json::from_value(args["binaryFiles"].take())?;
      unchanged = target == e.account_id && files == e.files && binary == e.binary_files;
      e.account_id = target;
      e.files = files;
      e.binary_files = binary;
    }
    "employee_swap" => swap(&tx, &mut e, &args)?,
    "employee_restore" => e = load(&tx, &e.id, Some(required(&args, "snapshotId")?))?,
    "employee_undo" => {
      // Restore and undo end the previous swap. Ordinary edits are backed up before rollback.
      let sid: String = tx
        .query_row(
          "SELECT id FROM (SELECT id,action FROM snapshots WHERE employee_id=?1
          AND action!='employee_update' ORDER BY revision DESC LIMIT 1) WHERE action='employee_swap'",
          [&e.id],
          |r| r.get(0),
        )
        .optional()?
        .ok_or("没有可撤销的换绑")?;
      e = load(&tx, &e.id, Some(&sid))?;
    }
    _ => unreachable!(),
  }
  if action != "employee_update" {
    if let Some(id) = &e.account_id {
      validate(id, true)?;
    }
  }
  if unchanged {
    // Polling an unchanged account must not evict earlier snapshots.
    profile_bytes(&e)?;
    return Ok(serde_json::to_value(e)?);
  }
  e.revision = revision;
  let result = save(&tx, &mut e, action)?;
  tx.commit()?;
  Ok(result)
}

fn allocate_identity(db: &Connection, e: &mut Employee, name: Option<&str>) -> Checked<()> {
  if let Some(name) = name.filter(|s| !s.trim().is_empty()) {
    e.name = normalize_name(name)?;
  } else {
    let base = e.name.clone();
    let mut n = 1;
    let mut taken = db.prepare("SELECT 1 FROM employees WHERE name_key=?1")?;
    while taken.exists([e.name.to_lowercase()])? {
      n += 1;
      let suffix = format!(" ({n})");
      e.name = base.chars().take(60 - suffix.len()).collect::<String>() + &suffix;
    }
  }
  if !valid_handle(&e.handle) {
    e.handle = "employee".into();
  }
  let base = e.handle.clone();
  let mut n = 1;
  let mut taken = db.prepare("SELECT 1 FROM employees WHERE handle=?1")?;
  while taken.exists([&e.handle])? {
    n += 1;
    let suffix = format!("-{n}");
    e.handle = base[..base.len().min(40 - suffix.len())]
      .trim_end_matches('-')
      .to_owned()
      + &suffix;
  }
  Ok(())
}

// Muse4AI format 1 limits refer to original bytes, before base64 or ZIP compression.
const SKILLS: &str = "workspace/custom-skills/";
const MAX_FILES: usize = 2000;
const MAX_FILE: usize = 4 * 1024 * 1024;
const MAX_TOTAL: usize = 64 * 1024 * 1024;
const MAX_MANIFEST: usize = 2 * 1024 * 1024;
const MAX_ZIP: usize = MAX_TOTAL + MAX_MANIFEST + 4 * 1024 * 1024;

fn safe_path(path: &str) -> bool {
  path.encode_utf16().count() <= 512
    && !path.contains(char::is_control)
    && !path.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
    && path.split('/').all(|part| {
      let stem = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
      !part.is_empty()
        && !part.ends_with([' ', '.'])
        && !matches!(stem.as_str(), "CON" | "AUX" | "NUL" | "PRN")
        && !(stem.len() == 4
          && (stem.starts_with("COM") || stem.starts_with("LPT"))
          && stem.as_bytes()[3].is_ascii_digit())
    })
}

fn profile_path(path: &str) -> bool {
  safe_path(path)
    && (matches!(
      path,
      "IDENTITY.md"
        | "SOUL.md"
        | "MEMORY.md"
        | "USER.md"
        | "AGENTS.md"
        | "TOOLS.md"
        | "HEARTBEAT.md"
        | "PROACTIVE_PREFERENCES.md"
        | "config/home.yaml"
        | "config/skills.yaml"
    ) || path.starts_with("memory/")
      || path.starts_with(SKILLS))
}

fn is_text(data: &[u8]) -> bool {
  !data.contains(&0) && std::str::from_utf8(data).is_ok()
}

fn check_file(path: &str, size: usize, binary: bool, total: &mut usize) -> Result<(), String> {
  if !profile_path(path) {
    return Err("文件路径无效或超出员工档案范围".into());
  }
  if binary && !path.starts_with(SKILLS) {
    return Err("仅自定义技能目录支持二进制资源".into());
  }
  if size > MAX_FILE || size > MAX_TOTAL - *total {
    return Err("员工档案单文件不得超过 4 MiB，总计不得超过 64 MiB".into());
  }
  *total += size;
  Ok(())
}

pub(crate) fn check_profile(files: &BTreeMap<String, Vec<u8>>) -> Result<(), String> {
  if files.len() > MAX_FILES {
    return Err("员工档案超过 2000 个文件".into());
  }
  let mut total = 0;
  for (path, bytes) in files {
    check_file(path, bytes.len(), !is_text(bytes), &mut total)?;
  }
  Ok(())
}

fn profile_bytes(e: &Employee) -> Checked<BTreeMap<&str, Cow<'_, [u8]>>> {
  if e.files.len() + e.binary_files.len() > MAX_FILES {
    return Err("员工档案超过 2000 个文件".into());
  }
  let mut total = 0;
  let mut files = BTreeMap::new();
  for (path, text) in &e.files {
    check_file(path, text.len(), false, &mut total)?;
    if text.contains('\0') {
      return Err("文本不能含 NUL，二进制资源请使用 binaryFiles".into());
    }
    files.insert(path.as_str(), Cow::Borrowed(text.as_bytes()));
  }
  for (path, encoded) in &e.binary_files {
    if e.files.contains_key(path) {
      return Err("files 与 binaryFiles 不能包含相同路径".into());
    }
    if encoded.len() > MAX_FILE.div_ceil(3) * 4 {
      return Err("技能资源超过 4 MiB".into());
    }
    let bytes = STANDARD
      .decode(encoded)
      .map_err(|_| "技能资源 base64 编码无效")?;
    check_file(path, bytes.len(), true, &mut total)?;
    files.insert(path.as_str(), Cow::Owned(bytes));
  }
  Ok(files)
}

#[derive(Deserialize, Serialize)]
struct FileRef {
  path: String,
  size: usize,
  sha256: String,
  // Upstream ignores extra fields. Keep explicitly binary empty or UTF-8 assets on Board.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  binary: bool,
}

#[derive(Deserialize)]
struct Manifest {
  format: u32,
  name: String,
  handle: Option<String>,
  #[serde(default)]
  description: String,
  #[serde(default)]
  avatar: u32,
  files: Vec<FileRef>,
}

fn digest(data: impl AsRef<[u8]>) -> String {
  format!("{:x}", Sha256::digest(data))
}

fn export_zip(e: &Employee, at: String) -> Checked<String> {
  let contents = profile_bytes(e)?;
  let files: Vec<_> = contents
    .iter()
    .map(|(&path, bytes)| FileRef {
      path: path.to_owned(),
      size: bytes.len(),
      sha256: digest(bytes),
      binary: e.binary_files.contains_key(path) && is_text(bytes),
    })
    .collect();
  // Explicit allowlist keeps local IDs, bindings and automation state out of portable backups.
  let manifest = serde_json::to_vec(&json!({
    "app":"muse4ai", "format":1, "name":e.name, "handle":e.handle,
    "description":e.description, "avatar":e.avatar, "exportedAt":at, "files":files
  }))?;
  if manifest.len() > MAX_MANIFEST {
    return Err("档案清单过大".into());
  }
  let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
  let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
  zip.start_file("employee.json", options)?;
  zip.write_all(&manifest)?;
  for (path, bytes) in contents {
    zip.start_file(format!("files/{path}"), options)?;
    zip.write_all(&bytes)?;
  }
  Ok(STANDARD.encode(zip.finish()?.into_inner()))
}

fn import_zip(data: &str) -> Checked<Employee> {
  if data.len() > MAX_ZIP.div_ceil(3) * 4 {
    return Err("ZIP 过大".into());
  }
  let bytes = STANDARD
    .decode(data)
    .map_err(|_| "ZIP 的 base64 编码无效")?;
  if bytes.len() > MAX_ZIP {
    return Err("ZIP 过大".into());
  }
  // zip 2.2 indexes by name, collapsing duplicate entries. Compare with the original
  // ZIP32 directory count before trusting its index. Muse4AI writes no archive comment.
  let end = bytes.last_chunk::<22>().ok_or("ZIP 不完整")?;
  if &end[..8] != b"PK\x05\x06\0\0\0\0" || end[8..10] != end[10..12] || end[20..] != [0, 0] {
    return Err("仅支持无注释的单卷 ZIP".into());
  }
  let count = u16::from_le_bytes([end[10], end[11]]) as usize;
  if count > MAX_FILES * 2 + 64 {
    return Err("ZIP 条目过多".into());
  }
  let mut archive = ZipArchive::new(Cursor::new(&bytes))?;
  if archive.len() != count || archive.offset() != 0 {
    return Err("ZIP 有重复条目或目录异常".into());
  }
  let mut raw = None;
  let mut files = BTreeMap::new();
  let mut total = 0;
  for index in 0..count {
    let entry = archive.by_index(index)?;
    let name = entry.name();
    if entry.is_symlink() || name.as_bytes() != entry.name_raw() {
      return Err("ZIP 含符号链接或无效文件名".into());
    }
    // The ZIP reader uses the central name. Refuse a conflicting name in the local header.
    let local = bytes
      .get(usize::try_from(entry.header_start())?..)
      .ok_or("ZIP 文件头无效")?;
    if local.len() < 30
      || usize::from(u16::from_le_bytes([local[26], local[27]])) != name.len()
      || !local[30..].starts_with(name.as_bytes())
    {
      return Err("ZIP 文件名不一致".into());
    }
    if entry.is_dir() {
      let dir = name.strip_suffix('/').ok_or("ZIP 目录名无效")?;
      if entry.size() != 0 || !(dir == "files" || (dir.starts_with("files/") && safe_path(dir))) {
        return Err("ZIP 目录无效".into());
      }
      continue;
    }
    let size = usize::try_from(entry.size())?;
    let path = if name == "employee.json" {
      if size > MAX_MANIFEST {
        return Err("档案清单过大".into());
      }
      None
    } else {
      let path = name
        .strip_prefix("files/")
        .filter(|p| profile_path(p))
        .ok_or("ZIP 路径无效")?;
      if size > MAX_FILE || total + size > MAX_TOTAL || files.len() >= MAX_FILES {
        return Err("ZIP 解压后超过档案限制".into());
      }
      total += size;
      Some(path.to_owned())
    };
    // Never extract to disk. Read one byte past the claim to detect forged sizes and verify CRC.
    let mut body = Vec::new();
    entry
      .take(size as u64 + 1)
      .read_to_end(&mut body)
      .map_err(|_| "ZIP 文件损坏")?;
    if body.len() != size {
      return Err("ZIP 文件大小不符".into());
    }
    if let Some(path) = path {
      files.insert(path, body);
    } else {
      raw = Some(body);
    }
  }
  let m: Manifest = serde_json::from_slice(&raw.ok_or("ZIP 缺少 employee.json")?)
    .map_err(|_| "employee.json 格式无效")?;
  if m.format != 1 || files.len() != m.files.len() {
    return Err("档案格式或文件数量不符".into());
  }
  let mut e = Employee {
    name: normalize_name(&m.name)?,
    handle: m.handle.unwrap_or_default(),
    description: m.description,
    avatar: m.avatar,
    ..Employee::default()
  };
  for item in m.files {
    let body = files
      .remove(&item.path)
      .ok_or("清单有重复项或缺少对应文件")?;
    if body.len() != item.size || digest(&body) != item.sha256 {
      return Err("档案文件校验失败".into());
    }
    if item.binary || !is_text(&body) {
      if !item.path.starts_with(SKILLS) {
        return Err("仅自定义技能目录支持二进制资源".into());
      }
      e.binary_files.insert(item.path, STANDARD.encode(body));
    } else {
      e.files.insert(item.path, String::from_utf8(body)?);
    }
  }
  Ok(e)
}

#[cfg(test)]
mod tests {
  use super::*;
  use tempfile::tempdir;

  mod profile;

  fn call(root: &Path, action: &str, args: Value) -> Value {
    handle(root, action, args).unwrap()
  }

  fn create(root: &Path) -> Value {
    call(
      root,
      "employee_create",
      json!({"name":"编辑", "handle":"editor", "accountId":"local-a",
      "avatar":3, "description":"测试", "files":{"IDENTITY.md":"初稿", "memory/topics/参考.md":"注释"}}),
    )
  }

  fn history(root: &Path, id: &Value) -> Value {
    call(root, "employee_snapshots", json!({"id":id}))
  }

  #[test]
  fn profile_contract_uniqueness_and_confirmed_delete() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    assert_eq!(call(root, "employee_list", json!({})), json!([]));
    let e = create(root);
    assert!(root.join("employees.sqlite3").is_file());
    assert_eq!(e.as_object().unwrap().len(), 14);
    assert_eq!(e["revision"], 1);
    assert_eq!(e["autoSwap"], false);
    assert!(e["updatedAt"].as_i64().unwrap() > 0);
    assert_eq!(call(root, "employee_list", json!({})), json!([e]));
    let id = &e["id"];
    for bad in [
      json!({"name":"角色","handle":"EDITOR"}),
      json!({"name":" 编辑 ","handle":"other"}),
      json!({"name":"角色","handle":"other","accountId":"local-a"}),
      json!({"name":"角色","handle":"-bad"}),
    ] {
      assert!(handle(root, "employee_create", bad).is_err());
    }
    let updated = call(
      root,
      "employee_update",
      json!({"id":id,"revision":1,"name":"修改","autoSwap":true}),
    );
    assert_eq!(updated["autoSwap"], true);
    assert_eq!(updated["files"], e["files"]);
    for (rev, name) in [(1, "修改"), (2, "编辑")] {
      assert!(handle(
        root,
        "employee_delete",
        json!({"id":id,"revision":rev,"confirmName":name})
      )
      .is_err());
    }
    assert_eq!(history(root, id)[0]["employee"], e);
    assert_eq!(
      call(
        root,
        "employee_delete",
        json!({"id":id,"revision":2,"confirmName":"修改"})
      ),
      true
    );
    assert_eq!(history(root, id), json!([]));
    assert_eq!(call(root, "employee_list", json!({})), json!([]));
  }

  #[test]
  fn racing_updates_accept_only_one_revision() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let e = create(root);
    let update = || {
      handle(
        root,
        "employee_update",
        json!({"id":e["id"],"revision":1,"avatar":4}),
      )
    };
    let mut results = std::thread::scope(|s| {
      let other = s.spawn(update);
      [update(), other.join().unwrap()]
    });
    results.sort_by_key(Result::is_err);
    assert_eq!(results[0].as_ref().unwrap()["revision"], 2);
    assert!(results[1].as_ref().unwrap_err().contains("版本冲突"));
    assert_eq!(history(root, &e["id"]).as_array().unwrap().len(), 1);
  }

  #[test]
  fn snapshots_belong_to_one_employee_and_restore_advances_revision() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let id = &create(root)["id"];
    let other = call(
      root,
      "employee_create",
      json!({"name":"副本","handle":"other"}),
    );
    for rev in 1..=32 {
      call(
        root,
        "employee_update",
        json!({"id":id,"revision":rev,"avatar":rev}),
      );
    }
    let rows = history(root, id);
    assert_eq!(rows.as_array().unwrap().len(), 30);
    assert_eq!(rows[0]["employee"]["revision"], 32);
    assert_eq!(rows[29]["employee"]["revision"], 3);
    assert!(rows[0]["createdAt"].is_number());
    let sid = &rows[29]["snapshotId"];
    for op in ["employee_restore", "employee_export"] {
      assert!(handle(
        root,
        op,
        json!({"id":other["id"],"revision":1,"snapshotId":sid})
      )
      .is_err());
    }
    let restored = call(
      root,
      "employee_restore",
      json!({"id":id,"revision":33,"snapshotId":sid}),
    );
    assert_eq!(restored["avatar"], 2);
    assert_eq!(restored["revision"], 34);
    assert_eq!(history(root, id)[0]["employee"]["avatar"], 32);
    assert!(handle(root, "employee_export", json!({"id":id,"snapshotId":sid})).is_err());
  }

  #[test]
  fn merge_clean_unbind_and_undo_are_local_and_lossless() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let e = create(root);
    let id = &e["id"];
    let bind = |revision: i64, account: Value, mode: &str| {
      call(
        root,
        "employee_swap",
        json!({"id":id,"revision":revision,"accountId":account,"mode":mode}),
      )
    };
    assert!(handle(
      root,
      "employee_swap",
      json!({"id":id,"revision":1,"mode":"clean"})
    )
    .is_err());
    assert!(handle(
      root,
      "employee_update",
      json!({"id":id,"revision":1,"accountId":null})
    )
    .is_err());
    let unbound = bind(1, Value::Null, "clean");
    assert!(unbound["accountId"].is_null());
    assert_eq!(unbound["files"], e["files"]);
    let current = json!({"IDENTITY.md":"新稿","workspace/custom-skills/画图/SKILL.md":"新技能"});
    call(
      root,
      "employee_update",
      json!({"id":id,"revision":2,"files":current}),
    );
    let merged = bind(3, json!("local-a"), "merge");
    assert_eq!(merged["files"]["IDENTITY.md"], "新稿");
    assert_eq!(merged["files"]["memory/topics/参考.md"], "注释");
    let undone = call(root, "employee_undo", json!({"id":id,"revision":4}));
    assert!(undone["accountId"].is_null());
    assert_eq!(undone["files"], current);
    assert!(handle(root, "employee_undo", json!({"id":id,"revision":5})).is_err());
    assert_eq!(bind(5, json!("local-a"), "clean")["files"], current);
  }

  #[test]
  fn occupied_account_rolls_back_swap_undo_and_restore() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let id = &create(root)["id"];
    let changed = call(
      root,
      "employee_swap",
      json!({"id":id,"revision":1,"accountId":"local-b","mode":"merge"}),
    );
    let before = history(root, id);
    let other = call(
      root,
      "employee_create",
      json!({"name":"另一个","handle":"other","accountId":"local-a"}),
    );
    for op in ["employee_undo", "employee_restore", "employee_swap"] {
      let error = handle(
        root,
        op,
        json!({"id":id,"revision":2,"accountId":"local-a","mode":"clean",
        "snapshotId":before[0]["snapshotId"]}),
      )
      .unwrap_err();
      assert!(error.contains("已绑定"));
      assert_eq!(history(root, id), before);
    }
    assert_eq!(
      call(root, "employee_list", json!({})),
      json!([other, changed])
    );
    call(
      root,
      "employee_swap",
      json!({"id":other["id"],"revision":1,"accountId":null,"mode":"clean"}),
    );
    assert_eq!(
      call(root, "employee_undo", json!({"id":id,"revision":2}))["accountId"],
      "local-a"
    );
  }

  #[test]
  fn portable_backups_preserve_selected_version_without_binding() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let e = create(root);
    let id = &e["id"];
    call(
      root,
      "employee_update",
      json!({"id":id,"revision":1,"autoSwap":true,"files":{}}),
    );
    let stale = handle(root, "employee_export", json!({"id":id,"revision":1})).unwrap_err();
    assert!(stale.contains("版本冲突"));
    assert!(handle(root, "employee_export", json!({"id":id,"revision":2})).is_ok());
    let sid = &history(root, id)[0]["snapshotId"];
    let backup = call(root, "employee_export", json!({"id":id,"snapshotId":sid}));
    let copy = call(root, "employee_import", backup);
    assert_eq!(copy["name"], "编辑 (2)");
    assert_eq!(copy["handle"], "editor-2");
    assert_eq!(copy["files"], e["files"]);
    assert_eq!(copy["avatar"], 3);
    assert_ne!(copy["id"], *id);
    assert!(copy["accountId"].is_null());
    let mut latest = call(root, "employee_export", json!({"id":id}));
    let bytes = STANDARD.decode(latest["data"].as_str().unwrap()).unwrap();
    let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
    let manifest: Value = serde_json::from_reader(zip.by_name("employee.json").unwrap()).unwrap();
    assert_eq!(manifest["app"], "muse4ai");
    for key in ["id", "accountId", "revision", "autoSwap"] {
      assert!(manifest.get(key).is_none());
    }
    latest["name"] = json!("指定名称");
    let fresh = call(root, "employee_import", latest);
    assert_eq!(fresh["name"], "指定名称");
    assert_eq!(fresh["autoSwap"], false);
    assert_eq!(fresh["files"], json!({}));
  }

  fn package(manifest: Value, path: &str, body: &[u8]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("employee.json", options).unwrap();
    zip.write_all(manifest.to_string().as_bytes()).unwrap();
    zip.start_file(path, options).unwrap();
    zip.write_all(body).unwrap();
    zip.finish().unwrap().into_inner()
  }

  #[test]
  fn strict_manifest_and_bounded_zip_import_are_atomic() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let path = "files/USER.md";
    let m = json!({"format":1,"app":"muse4ai","name":"员工","handle":null,"description":"",
      "accountId":"ignore","autoSwap":true,"files":[{"path":"USER.md","size":2,"sha256":digest("ok")}]});
    let valid = package(m.clone(), path, b"ok");
    let mut wrong_size = m.clone();
    wrong_size["files"][0]["size"] = json!(3);
    let mut bad_format = m.clone();
    bad_format["format"] = json!(2);
    let mut oversized = valid.clone();
    let cd = oversized
      .windows(4)
      .rposition(|sig| sig == b"PK\x01\x02")
      .unwrap();
    oversized[cd + 24..cd + 28].copy_from_slice(&u32::MAX.to_le_bytes());
    for bad in [
      vec![],
      package(m.clone(), path, b"no"),
      package(m.clone(), path, b"\xff\xfe"),
      package(m.clone(), "files/../USER.md", b"ok"),
      package(m.clone(), "files/SOUL.md", b"ok"),
      package(bad_format, path, b"ok"),
      package(wrong_size, path, b"ok"),
      oversized,
    ] {
      assert!(handle(
        root,
        "employee_import",
        json!({"data":STANDARD.encode(bad)})
      )
      .is_err());
    }
    assert_eq!(call(root, "employee_list", json!({})), json!([]));
    let e = call(
      root,
      "employee_import",
      json!({"data":STANDARD.encode(valid)}),
    );
    assert_eq!(e["files"], json!({"USER.md":"ok"}));
    assert!(e["accountId"].is_null());
    assert_eq!(e["autoSwap"], false);
    assert_eq!(e["handle"], "employee");
  }

  #[test]
  fn zip_rejects_duplicate_names_links_and_inconsistent_local_headers() {
    let manifest =
      json!({"format":1,"name":"测试","files":[{"path":"USER.md","size":2,"sha256":digest("ok")}]});
    let mut changed = package(manifest.clone(), "files/USER.md", b"ok");
    let offset = changed
      .windows(13)
      .position(|s| s == b"files/USER.md")
      .unwrap();
    changed[offset..offset + 13].copy_from_slice(b"../outside.md");
    assert!(import_zip(&STANDARD.encode(changed)).is_err());
    for link in [true, false] {
      let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
      let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
      zip.start_file("employee.json", options).unwrap();
      zip.write_all(manifest.to_string().as_bytes()).unwrap();
      if link {
        zip.add_symlink("files/USER.md", "ok", options).unwrap();
      } else {
        for path in ["files/USER.md", "files/SOUL.md"] {
          zip.start_file(path, options).unwrap();
          zip.write_all(b"ok").unwrap();
        }
      }
      let mut bytes = zip.finish().unwrap().into_inner();
      while let Some(i) = bytes.windows(13).position(|s| s == b"files/SOUL.md") {
        bytes[i..i + 13].copy_from_slice(b"files/USER.md");
      }
      assert!(import_zip(&STANDARD.encode(bytes)).is_err());
    }
  }

  #[test]
  fn undo_after_an_edit_backs_up_the_latest_profile_and_keeps_settings_read_only() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let initial = call(
      root,
      "employee_create",
      json!({"name":"备份","handle":"backup",
      "accountId":"test-1","files":{"config/home.yaml":"theme: light"}}),
    );
    let id = &initial["id"];
    call(
      root,
      "employee_swap",
      json!({"id":id,"revision":1,"mode":"clean","accountId":"test-2"}),
    );
    assert!(handle(
      root,
      "employee_update",
      json!({"id":id,"revision":2,"files":{}})
    )
    .is_err());
    let edit = call(
      root,
      "employee_update",
      json!({"id":id,"revision":2,"description":"修改",
      "files":{"config/home.yaml":"theme: light","USER.md":"用户"}}),
    );
    let undo = call(root, "employee_undo", json!({"id":id,"revision":3}));
    assert_eq!(undo["accountId"], initial["accountId"]);
    assert_eq!(undo["files"], initial["files"]);
    assert_eq!(undo["description"], initial["description"]);
    assert_eq!(history(root, id)[0]["employee"], edit);
  }

  #[test]
  fn paths_are_restricted_on_direct_edits_too() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let id = &create(root)["id"];
    for bad in [
      "/USER.md",
      "memory/../USER.md",
      "memory/./x",
      "memory//x",
      "memory/C:/x",
      "memory/aux.txt",
      "memory/abc\\x",
      "config/secrets.yaml",
      "cookies.json",
      "memory/sub/file.",
    ] {
      assert!(handle(
        root,
        "employee_update",
        json!({"id":id,"revision":1,"files":{(bad):"x"}})
      )
      .is_err());
    }
    assert_eq!(history(root, id), json!([]));
    assert!(check_profile(&BTreeMap::from([(
      "SOUL.md".into(),
      vec![b'x'; MAX_FILE + 1]
    )]))
    .is_err());
  }
}
