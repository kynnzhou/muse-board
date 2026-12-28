//! Employee profile transfers. A complete target backup must be durable before the first write.
use crate::{
  employees,
  session_manager::{ManagerSnapshot, SessionManager},
  storage::{now_ms, AuthState},
  workspace::{self, field},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
  collections::{BTreeMap, BTreeSet},
  path::Path,
  sync::Arc,
  time::Duration,
};

type Files = BTreeMap<String, Vec<u8>>;
type Result<T> = std::result::Result<T, String>;
trait Remote {
  async fn read(&self, account: &str) -> Result<Files>;
  async fn write(&self, account: &str, path: &str, body: Option<&[u8]>) -> Result<()>;
}
impl Remote for SessionManager {
  async fn read(&self, account: &str) -> Result<Files> {
    self.employee_profile_read(account).await
  }
  async fn write(&self, account: &str, path: &str, body: Option<&[u8]>) -> Result<()> {
    self.employee_profile_write(account, path, body).await
  }
}
fn err(e: rusqlite::Error) -> String {
  format!("员工同步记录不可用: {e}")
}
fn db(root: &Path) -> Result<Connection> {
  let c = Connection::open(root.join("employees.sqlite3")).map_err(err)?;
  c.execute_batch("PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS profile_transfer(employee TEXT PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
 target TEXT NOT NULL, state TEXT NOT NULL, backup TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS profile_sync(employee TEXT PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
 fingerprint TEXT, error TEXT, checked INTEGER);").map_err(err)?;
  Ok(c)
}
fn bound_fingerprint(account: &str, files: &Files) -> String {
  format!("{account}:{}", fingerprint(files))
}
fn fingerprint(files: &Files) -> String {
  let mut h = Sha256::new();
  for (path, body) in files {
    h.update((path.len() as u64).to_le_bytes());
    h.update(path);
    h.update((body.len() as u64).to_le_bytes());
    h.update(body);
  }
  format!("{:x}", h.finalize())
}
pub(crate) fn unpack(v: &Value) -> Result<Files> {
  let mut files = Files::new();
  for (path, body) in v["files"].as_object().ok_or("档案无效")? {
    files.insert(
      path.clone(),
      body.as_str().ok_or("文件无效")?.as_bytes().to_vec(),
    );
  }
  if let Some(map) = v["binaryFiles"].as_object() {
    for (path, body) in map {
      if files
        .insert(
          path.clone(),
          STANDARD
            .decode(body.as_str().ok_or("文件无效")?)
            .map_err(|_| "附件编码无效")?,
        )
        .is_some()
      {
        return Err("档案路径重复".into());
      }
    }
  }
  employees::check_profile(&files)?;
  Ok(files)
}
fn packed(files: &Files) -> Value {
  packed_like(files, &Value::Null)
}
// A skill asset may contain valid UTF-8 or be empty. Keep explicit binary metadata
// when its bytes have not changed, even if another file was edited or migrated.
pub(crate) fn packed_like(files: &Files, profile: &Value) -> Value {
  let mut data = json!({"files":{},"binaryFiles":{}});
  for (path, body) in files {
    match std::str::from_utf8(body) {
      Ok(s) if !body.contains(&0) => {
        if let Some(encoded) = profile["binaryFiles"][path].as_str() {
          if STANDARD.encode(body) == encoded {
            data["binaryFiles"][path] = json!(encoded);
            continue;
          }
        }
        data["files"][path] = json!(s);
      }
      _ => data["binaryFiles"][path] = json!(STANDARD.encode(body)),
    }
  }
  data
}
fn changes<'a>(before: &'a Files, after: &'a Files) -> BTreeSet<&'a str> {
  before
    .keys()
    .chain(after.keys())
    .filter(|p| before.get(*p) != after.get(*p))
    .map(String::as_str)
    .collect()
}
fn plan(e: &Value, args: &Value, remote: &Files) -> Result<(Files, Value)> {
  employees::check_profile(remote)?;
  let local = unpack(e)?;
  let op = field(args, "operation");
  let mode = field(args, "mode");
  let target = field(args, "accountId");
  if target.is_empty()
    || !matches!(op, "pull" | "push" | "swap")
    || !matches!(mode, "merge" | "clean")
    || (op == "swap") == (e["accountId"] == target)
  {
    return Err("账号或档案操作无效".into());
  }
  let mut next = remote.clone();
  let before = if op == "pull" {
    &local
  } else {
    if mode == "clean" {
      if !local.keys().any(|p| !p.starts_with("config/")) {
        return Err("没有可加载的档案，不能清理目标".into());
      }
      // Muse allows removals only under memory and custom skills, never in the home directory.
      next.retain(|p, _| !p.starts_with("memory/") && !p.starts_with("workspace/custom-skills/"));
    }
    for (path, body) in &local {
      if !path.starts_with("config/") {
        next.insert(path.clone(), body.clone());
      }
    }
    remote
  };
  employees::check_profile(&next)?;
  let diff:Vec<_>=changes(before,&next).into_iter().map(|path|json!({"path":path,"kind":if !before.contains_key(path){"add"}else if !next.contains_key(path){"delete"}else{"update"}})).collect();
  // Bind confirmation to both endpoints, including unmodified files that may have changed since preview.
  let key = json!([
    e["id"],
    e["revision"],
    target,
    op,
    mode,
    fingerprint(remote)
  ]);
  let token = format!("{:x}", Sha256::digest(key.to_string()));
  Ok((next, json!({"token":token,"changes":diff})))
}
fn record(root: &Path, id: &str) -> Result<Option<(String, Value)>> {
  let row: Option<(String, String)> = db(root)?
    .query_row(
      "SELECT state,backup FROM profile_transfer WHERE employee=?1",
      [id],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(err)?;
  row
    .map(|(s, b)| Ok((s, serde_json::from_str(&b).map_err(|_| "同步记录已损坏")?)))
    .transpose()
}
pub fn available(root: &Path, employee: &str, target: &str) -> Result<()> {
  if !root.join("employees.sqlite3").exists() {
    return Ok(());
  }
  let busy=db(root)?.query_row("SELECT EXISTS(SELECT 1 FROM profile_transfer WHERE state!='done' AND (employee=?1 OR target=?2 OR json_extract(backup,'$.source')=?2 OR employee IN (SELECT id FROM employees WHERE account_id=?2)))",params![employee,target],|r|r.get::<_,bool>(0)).map_err(err)?;
  if busy {
    return Err("有未完成的档案迁移，请先重试或撤销".into());
  }
  Ok(())
}
fn status(root: &Path, e: &Value) -> Result<Value> {
  let id = field(e, "id");
  let c = db(root)?;
  let error: Option<String> = c
    .query_row(
      "SELECT error FROM profile_sync WHERE employee=?1",
      [id],
      |r| r.get(0),
    )
    .optional()
    .map_err(err)?
    .flatten();
  let mut v = json!({"pending":false,"canUndo":false,"error":error});
  if let Some((state, j)) = record(root, id)? {
    v["pending"] = json!(state != "done");
    v["canUndo"] = json!(state != "done" || e["revision"] == j["committed"]);
    v["accountId"] = j["target"].clone();
    v["automatic"] = j["automatic"].clone();
    v["reason"] = j["reason"].clone();
  }
  Ok(v)
}
fn sync_base(root: &Path, id: &str) -> Result<Option<String>> {
  db(root)?
    .query_row(
      "SELECT fingerprint FROM profile_sync WHERE employee=?1",
      [id],
      |r| r.get(0),
    )
    .optional()
    .map_err(err)
    .map(Option::flatten)
}
fn check_sync(root: &Path, id: &str, target: &str, local: &Files) -> Result<()> {
  let prior = sync_base(root, id)?;
  // Empty can mean the user deleted the last file after a successful sync.
  if (prior.is_none() && local.is_empty()) || prior == Some(bound_fingerprint(target, local)) {
    return Ok(());
  }
  Err("本机有未同步的编辑，请先在员工页预览差异".into())
}
fn note(root: &Path, id: &str, problem: Option<&str>, fingerprint: Option<String>) -> Result<()> {
  db(root)?
    .execute(
      "INSERT INTO profile_sync(employee,fingerprint,error,checked) VALUES(?1,?2,?3,?4)
 ON CONFLICT(employee) DO UPDATE SET fingerprint=coalesce(?2,fingerprint),error=?3,checked=?4",
      params![id, fingerprint, problem, now_ms()],
    )
    .map_err(err)?;
  Ok(())
}
fn save_record(root: &Path, id: &str, state: &str, j: &Value) -> Result<()> {
  db(root)?
    .execute(
      "INSERT OR REPLACE INTO profile_transfer(employee,target,state,backup) VALUES(?1,?2,?3,?4)",
      params![id, field(j, "target"), state, j.to_string()],
    )
    .map_err(err)?;
  Ok(())
}
// An interrupted transfer may already have written any subset. A third value belongs to
// another edit and must never be treated as a failed write or silently overwritten.
async fn reconcile(io: &impl Remote, target: &str, from: &Files, to: &Files) -> Result<()> {
  let current = io.read(target).await?;
  employees::check_profile(&current)?;
  let todo = changes(&current, to);
  for &path in &todo {
    if path.starts_with("config/") || current.get(path) != from.get(path) {
      return Err(format!("远端文件已变更，请核对 {path}"));
    }
  }
  for path in todo {
    io.write(target, path, to.get(path).map(Vec::as_slice))
      .await
      .map_err(|e| format!("写入 {path} 失败: {e}"))?;
  }
  // One full read-back verifies every byte and catches omitted deletions and unexpected files.
  if io.read(target).await? != *to {
    return Err("回读校验未通过，请核对档案".into());
  }
  Ok(())
}
fn commit(
  root: &Path,
  e: &Value,
  account: &Value,
  files: &Files,
  profile: &Value,
) -> Result<Value> {
  if e["accountId"] == *account && unpack(e)? == *files {
    return Ok(e.clone());
  }
  let mut args = packed_like(files, profile);
  args["id"] = e["id"].clone();
  args["revision"] = e["revision"].clone();
  args["accountId"] = account.clone();
  employees::checked(root, "employee_commit_remote", args, |_, _| Ok(()))
}
fn verify(root: &Path, snap: &ManagerSnapshot, e: &Value, target: &str) -> Result<()> {
  let current = workspace::employee(root, field(e, "id"))?;
  if current["revision"] != e["revision"] {
    return Err("员工档案已变更，请重新预览".into());
  }
  if !snap.accounts.iter().any(|a| {
    a.uuid == target && a.provider_id.is_muse() && a.auth_state == AuthState::Authenticated
  }) {
    return Err("请先登录目标 Muse 账号".into());
  }
  if let Some(old) = e["accountId"].as_str() {
    workspace::check_binding(snap, old, false)?;
  }
  workspace::check_binding(snap, target, true)?;
  if db(root)?
    .query_row(
      "SELECT EXISTS(SELECT 1 FROM employees WHERE account_id=?1 AND id<>?2)",
      params![target, field(e, "id")],
      |r| r.get::<_, bool>(0),
    )
    .map_err(err)?
  {
    return Err("目标账号已被其他员工绑定".into());
  }
  for t in workspace::list(root)? {
    if (t["accountId"] == target
      || (e["accountId"].is_string() && t["accountId"] == e["accountId"]))
      && !matches!(field(&t, "status"), "done" | "failed" | "cancelled")
    {
      let live = workspace::refresh(root, snap, t)?;
      if !matches!(field(&live, "status"), "done" | "failed" | "cancelled") {
        return Err("请先处理相关账号的未完成或待核对任务".into());
      }
    }
  }
  Ok(())
}
async fn complete(
  root: &Path,
  io: &impl Remote,
  e: &Value,
  mut j: Value,
  undo: bool,
) -> Result<Value> {
  let id = field(e, "id");
  let target = field(&j, "target");
  let mut original = unpack(&j["before"])?;
  let goal = unpack(&j["after"])?;
  if undo {
    // Newly created home files cannot be deleted. Only blank the ones already written by this transfer.
    let current = io.read(target).await?;
    for (path, body) in &goal {
      if !path.contains('/') && !original.contains_key(path) && current.contains_key(path) {
        if current[path] != *body && !current[path].is_empty() {
          return Err(format!("远端文件已变更，请核对 {path}"));
        }
        original.insert(path.clone(), Vec::new());
      }
    }
  }
  let (from, to, account, local) = if undo {
    (&goal, &original, &j["source"], unpack(&j["local"])?)
  } else {
    (&original, &goal, &j["target"], goal.clone())
  };
  if e["revision"] != j["revision"]
    && e["revision"] != j["committed"]
    && !(e["accountId"] == *account && unpack(e)? == local)
  {
    return Err("版本已更新，不能覆盖当前档案".into());
  }
  reconcile(io, target, from, to).await?;
  let saved = commit(root, e, account, &local, &j["local"])?;
  // Undo can restore an unsynced draft. Only the destination was actually read back.
  let base = if undo && j["source"] != j["target"] {
    field(&j, "syncBase").to_owned()
  } else {
    bound_fingerprint(target, to)
  };
  note(root, id, None, Some(base))?;
  if undo {
    db(root)?
      .execute("DELETE FROM profile_transfer WHERE employee=?1", [id])
      .map_err(err)?;
  } else {
    j["committed"] = saved["revision"].clone();
    save_record(root, id, "done", &j)?;
  }
  Ok(saved)
}
// Only one transfer may reserve a destination at once. Never hold the task dispatch lock
// while waiting on remote file I/O, so unrelated accounts remain available.
static TRANSFER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
async fn execute(
  root: &Path,
  mgr: &SessionManager,
  e: &Value,
  action: &str,
  args: &Value,
  automatic: bool,
) -> Result<Value> {
  let id = field(e, "id");
  if matches!(action, "employee_remote_retry" | "employee_remote_undo") {
    let (state, j) = record(root, id)?.ok_or("没有待处理的迁移")?;
    let undo = action == "employee_remote_undo" || state == "undo";
    if state == "done" && (!undo || e["revision"] != j["committed"]) {
      return Err("只能撤销最近且未被修改的迁移".into());
    }
    {
      let _guard = workspace::STAFF.lock().await;
      let _reservation = workspace::GATE.lock().await;
      let snap = mgr.get_snapshot().await;
      verify(root, &snap, e, field(&j, "target"))?;
      if undo {
        if let Some(old) = j["source"].as_str() {
          workspace::check_binding(&snap, old, true)?;
          if db(root)?
            .query_row(
              "SELECT EXISTS(SELECT 1 FROM employees WHERE account_id=?1 AND id<>?2)",
              params![old, id],
              |r| r.get::<_, bool>(0),
            )
            .map_err(err)?
          {
            return Err("原账号已绑定其他员工".into());
          }
        }
        save_record(root, id, "undo", &j)?;
      }
    }
    return complete(root, mgr, e, j, undo).await;
  }
  let target = field(args, "accountId");
  available(root, id, target)?;
  verify(root, &mgr.get_snapshot().await, e, target)?;
  let remote = mgr.read(target).await?;
  let (next, preview) = plan(e, args, &remote)?;
  let op = field(args, "operation");
  if action == "employee_remote_preview" {
    return Ok(preview);
  }
  if action == "employee_remote_apply" && preview["token"] != args["token"] {
    return Err("预览后档案发生变化，请重新核对".into());
  }
  if op == "pull" {
    let _guard = workspace::STAFF.lock().await;
    let _reservation = workspace::GATE.lock().await;
    verify(root, &mgr.get_snapshot().await, e, target)?;
    let local = unpack(e)?;
    if action == "employee_remote_sync" && local != remote {
      check_sync(root, id, target, &local)?;
    }
    let saved = commit(root, e, &e["accountId"], &next, e)?;
    note(root, id, None, Some(bound_fingerprint(target, &next)))?;
    if action == "employee_remote_sync" {
      let n = changes(&local, &next).len();
      let sid: Option<String> = db(root)?
        .query_row(
          "SELECT id FROM snapshots WHERE employee_id=?1 ORDER BY revision DESC LIMIT 1",
          [id],
          |r| r.get(0),
        )
        .optional()
        .map_err(err)?;
      return Ok(
        json!({"employee":saved,"local_only":false,"changed":n>0,"changed_files":n,"files":next.len(),"files_read":remote.len(),"snapshot_id":sid}),
      );
    }
    return Ok(saved);
  }
  if automatic && (next == remote || remote.iter().any(|(p, b)| next.get(p) != Some(b))) {
    return Err("自动换绑没有可迁移文件或存在同名冲突，请人工核对".into());
  }
  let j = json!({"target":target,"source":e["accountId"],"revision":e["revision"],"before":packed(&remote),"after":packed(&next),"local":{"files":e["files"],"binaryFiles":e["binaryFiles"]},"syncBase":sync_base(root, id)?,"automatic":automatic,"reason":args["reason"],"started":now_ms()});
  {
    let _guard = workspace::STAFF.lock().await;
    let _reservation = workspace::GATE.lock().await;
    let current = mgr.get_snapshot().await;
    verify(root, &current, e, target)?;
    if automatic {
      let rows = employees::handle(root, "employee_list", json!({}))?;
      if automatic_action(e, &current.accounts, rows.as_array().ok_or("员工列表无效")?).as_ref()
        != Some(args)
      {
        return Err("换绑条件已变化，请重新核对".into());
      }
    }
    save_record(root, id, "apply", &j)?;
  }
  complete(root, mgr, e, j, false).await
}
pub async fn run(root: &Path, mgr: &SessionManager, action: &str, args: Value) -> Result<Value> {
  let e = workspace::employee(root, field(&args, "id"))?;
  if action == "employee_remote_status" {
    return status(root, &e);
  }
  if !matches!(
    action,
    "employee_remote_preview"
      | "employee_remote_apply"
      | "employee_remote_sync"
      | "employee_remote_undo"
      | "employee_remote_retry"
  ) || args["revision"] != e["revision"]
  {
    return Err("操作无效或版本已变化，请刷新".into());
  }
  if action == "employee_remote_sync" && args["operation"] != "pull" {
    return Err("同步只允许读取".into());
  }
  let _guard = TRANSFER
    .try_lock()
    .map_err(|_| "有档案正在同步，请稍后重试")?;
  let result = execute(root, mgr, &e, action, &args, false).await;
  if let Err(problem) = &result {
    note(root, field(&e, "id"), Some(problem), None)?;
  }
  result
}
fn automatic_action(
  e: &Value,
  accounts: &[crate::storage::AccountRecord],
  employees: &[Value],
) -> Option<Value> {
  let id = e["accountId"].as_str()?;
  let source = accounts
    .iter()
    .find(|a| a.provider_id.is_muse() && a.uuid == id)?;
  let reason = if source.auth_state == AuthState::LoggedOut {
    "login"
  } else if source.quota_percent == Some(0) {
    "quota"
  } else {
    ""
  };
  if e["autoSwap"] == true && !reason.is_empty() {
    let targets = e["autoTargets"].as_array()?;
    let target = targets.iter().filter_map(Value::as_str).find(|target| {
      accounts.iter().any(|a| {
        a.provider_id.is_muse()
          && a.uuid == *target
          && a.auth_state == AuthState::Authenticated
          && a.quota_percent != Some(0)
      }) && !employees.iter().any(|e| e["accountId"] == *target)
    })?;
    return Some(json!({"operation":"swap","mode":"merge","accountId":target,"reason":reason}));
  }
  (e["syncEnabled"] == true && source.auth_state == AuthState::Authenticated)
    .then(|| json!({"operation":"pull","accountId":id,"mode":"merge"}))
}
async fn tick(root: &Path, mgr: &SessionManager) -> Result<()> {
  if !root.join("employees.sqlite3").exists() {
    return Ok(());
  }
  let list = employees::handle(root, "employee_list", json!({}))?;
  let rows = list.as_array().ok_or("员工列表无效")?;
  for e in rows
    .iter()
    .filter(|e| e["autoSwap"] == true || e["syncEnabled"] == true)
  {
    let Ok(_guard) = TRANSFER.try_lock() else {
      break;
    };
    let id = field(e, "id");
    if available(root, id, field(e, "accountId")).is_err() {
      continue;
    }
    let snap = mgr.get_snapshot().await;
    let Some(args) = automatic_action(e, &snap.accounts, rows) else {
      continue;
    };
    let action = if args["operation"] == "swap" {
      // Re-check the opt-in and destination immediately before adopting a background plan.
      if status(root, e)?["pending"] == true {
        continue;
      }
      "auto"
    } else {
      let checked: Option<u64> = db(root)?
        .query_row(
          "SELECT checked FROM profile_sync WHERE employee=?1",
          [id],
          |r| r.get(0),
        )
        .optional()
        .map_err(err)?;
      let last = checked.unwrap_or(0);
      if now_ms().saturating_sub(last) < 300_000
        && !workspace::list(root)?.iter().any(|t| {
          t["employeeId"] == e["id"]
            && t["status"] == "done"
            && t["createdAt"].as_u64().unwrap_or(0) > last
        })
      {
        continue;
      }
      "employee_remote_sync"
    };
    if let Err(problem) = execute(root, mgr, e, action, &args, true).await {
      note(root, id, Some(&problem), None)?;
    }
  }
  Ok(())
}
pub fn start(mgr: Arc<SessionManager>) {
  tauri::async_runtime::spawn(async move {
    let root = mgr.app_data_dir().await;
    loop {
      tokio::time::sleep(Duration::from_secs(30)).await;
      let _ = tick(&root, &mgr).await;
    }
  });
}
#[cfg(test)]
mod tests {
  use super::*;
  use std::cell::{Cell, RefCell};
  struct Fake {
    data: RefCell<Files>,
    writes: RefCell<Vec<String>>,
    fail: Cell<bool>,
  }
  impl Remote for Fake {
    async fn read(&self, _: &str) -> Result<Files> {
      Ok(self.data.borrow().clone())
    }
    async fn write(&self, _: &str, path: &str, body: Option<&[u8]>) -> Result<()> {
      assert!(!path.starts_with("config/"));
      assert!(body.is_some() || path.contains('/'));
      if self.writes.borrow().len() == 1 && self.fail.replace(false) {
        return Err("断线".into());
      }
      self.writes.borrow_mut().push(path.into());
      if let Some(data) = body {
        self.data.borrow_mut().insert(path.into(), data.to_vec());
      } else {
        self.data.borrow_mut().remove(path);
      }
      Ok(())
    }
  }
  fn sample() -> Value {
    json!({"name":"测试","handle":"demo","accountId":"A","files":{"SOUL.md":"style","MEMORY.md":"mem"},"binaryFiles":{"workspace/custom-skills/demo/icon":"AP8="}})
  }
  fn target() -> Files {
    Files::from([
      ("config/home.yaml".into(), b"keep".to_vec()),
      ("USER.md".into(), b"retained".to_vec()),
      ("memory/old.md".into(), b"prior".to_vec()),
    ])
  }
  #[test]
  fn confirmed_operation_includes_account_mode_and_remote_content() {
    let e = sample();
    let mut remote = target();
    let mut args = json!({"accountId":"B","operation":"swap","mode":"merge"});
    let (merged, preview) = plan(&e, &args, &remote).unwrap();
    assert_eq!(merged.len(), 6);
    assert_eq!(unpack(&packed(&merged)).unwrap(), merged);
    args["mode"] = json!("clean");
    let (clean, p) = plan(&e, &args, &remote).unwrap();
    assert_ne!(p["token"], preview["token"]);
    assert_eq!(clean["config/home.yaml"], b"keep");
    assert_eq!(clean["USER.md"], b"retained");
    let empty = json!({"files":{},"accountId":"A"});
    assert!(plan(&empty, &args, &remote).is_err());
    assert!(!clean.contains_key("memory/old.md"));
    remote.insert("memory/old.md".into(), vec![1]);
    assert_ne!(plan(&e, &args, &remote).unwrap().1["token"], p["token"]);
    args["operation"] = json!("pull");
    assert!(plan(&e, &args, &remote).is_err());
  }
  #[tokio::test]
  async fn interrupted_swap_resumes_from_disk_and_undo_restores_both_sides() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut profile = sample();
    profile["binaryFiles"]["workspace/custom-skills/demo/empty.bin"] = json!("");
    let e = employees::handle(root, "employee_create", profile).unwrap();
    let id = field(&e, "id");
    let before = target();
    let args = json!({"operation":"swap","accountId":"B","mode":"clean"});
    let (after, _) = plan(&e, &args, &before).unwrap();
    let io = Fake {
      data: RefCell::new(before.clone()),
      writes: RefCell::new(vec![]),
      fail: Cell::new(true),
    };
    let j = json!({"target":"B","source":"A","revision":e["revision"],"before":packed(&before),"after":packed(&after),"local":{"files":e["files"],"binaryFiles":e["binaryFiles"]},"syncBase":bound_fingerprint("A", &before)});
    save_record(root, id, "apply", &j).unwrap();
    assert!(complete(root, &io, &e, j, false).await.is_err());
    assert_eq!(workspace::employee(root, id).unwrap()["accountId"], "A");
    for a in ["A", "B"] {
      assert!(available(root, "", a).is_err());
    }
    assert!(available(root, "", "C").is_ok());
    let j = record(root, id).unwrap().unwrap().1;
    let saved = complete(root, &io, &e, j, false).await.unwrap();
    assert_eq!(saved["accountId"], "B");
    assert_eq!(saved["binaryFiles"], e["binaryFiles"]);
    assert_eq!(io.data.borrow().clone(), after);
    assert_eq!(io.writes.borrow().len(), changes(&before, &after).len());
    assert!(available(root, id, "B").is_ok());
    let j = record(root, id).unwrap().unwrap().1;
    let restored = complete(root, &io, &saved, j, true).await.unwrap();
    assert_eq!(restored["accountId"], "A");
    assert_eq!(restored["binaryFiles"], e["binaryFiles"]);
    assert_eq!(unpack(&restored).unwrap(), unpack(&e).unwrap());
    assert!(check_sync(root, id, "A", &unpack(&restored).unwrap()).is_err());
    assert!(check_sync(root, id, "A", &before).is_ok());
    assert!(check_sync(root, id, "A", &Files::new()).is_err());
    let mut restored_target = before;
    for path in ["SOUL.md", "MEMORY.md"] {
      restored_target.insert(path.into(), Vec::new());
    }
    assert_eq!(*io.data.borrow(), restored_target);
    assert!(record(root, id).unwrap().is_none());
  }
  #[tokio::test]
  async fn conflicting_remote_edit_is_never_overwritten() {
    let mut data = target();
    data.insert("SOUL.md".into(), b"external change".to_vec());
    let io = Fake {
      data: RefCell::new(data),
      writes: RefCell::new(vec![]),
      fail: Cell::new(false),
    };
    assert!(reconcile(&io, "B", &target(), &unpack(&sample()).unwrap())
      .await
      .is_err());
    assert!(io.writes.borrow().is_empty());
  }
  #[test]
  fn repeated_pull_preserves_revision_and_snapshot_count() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let e = employees::handle(root, "employee_create", sample()).unwrap();
    let first = commit(root, &e, &e["accountId"], &target(), &e).unwrap();
    let second = commit(root, &first, &e["accountId"], &target(), &first).unwrap();
    assert_eq!(first, second);
    let snapshots = employees::handle(root, "employee_snapshots", json!({"id":e["id"]})).unwrap();
    assert_eq!(snapshots.as_array().unwrap().len(), 1);
    assert_eq!(snapshots[0]["employee"]["files"], e["files"]);
  }
  #[test]
  fn automatic_move_requires_explicit_free_target_and_known_trigger() {
    let mut e = sample();
    let mut accounts:Vec<crate::storage::AccountRecord>=["A","B","C"].into_iter().map(|id|serde_json::from_value(json!({"uuid":id,"alias":id,"providerId":"muse","createdAtMs":1,"authState":"authenticated"})).unwrap()).collect();
    e["autoSwap"] = json!(true);
    e["autoTargets"] = json!(["B"]);
    assert!(automatic_action(&e, &accounts, &[]).is_none());
    accounts[0].auth_state = AuthState::LoggedOut;
    assert!(automatic_action(&e, &accounts, &[json!({"accountId":"B"})]).is_none());
    assert_eq!(
      automatic_action(&e, &accounts, &[]).unwrap()["accountId"],
      "B"
    );
    e["autoSwap"] = json!(false);
    assert!(automatic_action(&e, &accounts, &[]).is_none());
  }
}
