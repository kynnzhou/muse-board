//! Employee tools operate on the same local profiles and revision checks as the desktop UI.
use crate::session_manager::SessionManager;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{future::Future, sync::Arc};

type Out = Result<Value, String>;

pub async fn handle(
  app: &tauri::AppHandle,
  mgr: &Arc<SessionManager>,
  action: &str,
  mut args: Value,
) -> Result<Value, String> {
  if matches!(action, "employee_create" | "employee_set_account") {
    if let Some(reference) = args["account"].as_str() {
      let snapshot = mgr.get_snapshot().await;
      let accounts = snapshot
        .accounts
        .iter()
        .filter(|a| a.provider_id.is_muse())
        .map(|a| (a.uuid.as_str(), a.alias.as_str()));
      args["account"] = json!(account_id(accounts, reference.trim())?);
    }
  }
  dispatch(action, args, |command, input| {
    crate::workspace::run(app, mgr, command, input)
  })
  .await
}

fn account_id<'a>(
  accounts: impl Iterator<Item = (&'a str, &'a str)>,
  reference: &str,
) -> Result<&'a str, String> {
  if reference.is_empty() {
    return Err("请指定 Muse 账号".into());
  }
  let mut matched = None;
  for (id, alias) in accounts {
    if id == reference {
      return Ok(id);
    }
    if alias.eq_ignore_ascii_case(reference) {
      matched = Some(if matched.is_some() {
        Err("账号别名重复，请使用账号 ID")
      } else {
        Ok(id)
      });
    }
  }
  matched
    .unwrap_or(Err("未找到 Muse 账号"))
    .map_err(str::to_owned)
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
  args[key]
    .as_str()
    .filter(|s| !s.trim().is_empty())
    .ok_or_else(|| format!("缺少或无效的参数 {key}"))
}

fn resolve(rows: &mut [Value], args: &Value) -> Out {
  let reference = required(args, "employee")?.trim();
  let e = find_employee(rows, reference)?;
  if args.get("revision").is_some_and(|r| r != &e["revision"]) {
    return Err("员工档案版本冲突，请刷新后重试".into());
  }
  Ok(e)
}

fn find_employee(rows: &mut [Value], reference: &str) -> Out {
  if let Some(row) = rows.iter_mut().find(|e| e["id"] == reference) {
    return Ok(row.take());
  }
  let key = reference.trim_start_matches('@');
  let mut found = rows.iter_mut().filter(|e| {
    e["name"] == reference
      || e["handle"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(key))
  });
  let row = found.next().ok_or("未找到员工")?;
  if found.next().is_some() {
    return Err("员工名称有歧义，请使用员工编号".into());
  }
  Ok(row.take())
}

fn make_handle(name: &str, rows: &[Value]) -> String {
  let slug = name
    .split(|c: char| !c.is_ascii_alphanumeric())
    .filter(|p| !p.is_empty())
    .collect::<Vec<_>>()
    .join("-")
    .to_ascii_lowercase();
  let base = if slug.len() < 2 { "employee" } else { &slug };
  let mut value = base[..base.len().min(40)].trim_end_matches('-').to_owned();
  let mut n = 1;
  while rows.iter().any(|e| e["handle"] == value) {
    n += 1;
    let suffix = format!("-{n}");
    value = base[..base.len().min(40 - suffix.len())]
      .trim_end_matches('-')
      .to_owned()
      + &suffix;
  }
  value
}

// List/get are available to read-only clients. Never serialize a whole desktop record here.
fn basic(e: &Value) -> Value {
  let bound = !e["accountId"].is_null();
  json!({"id":e["id"],"handle":e["handle"],"name":e["name"],"description":e["description"],
    "avatar":e["avatar"],"has_account":bound,"status":if bound {"bound"} else {"needs_account"},
    "version":e["revision"],"revision":e["revision"],"updated_at":e["updatedAt"]})
}

fn managed(e: &Value) -> Value {
  let mut item = basic(e);
  item["auto_swap"] = e["autoSwap"].clone();
  item["swap_mode"] = e["swapMode"].clone();
  item["account"] = e["accountId"].clone();
  item
}

fn version(e: &Value) -> Value {
  json!({"id":e["id"],"revision":e["revision"]})
}

fn mode(args: &Value, key: &str) -> Result<&'static str, String> {
  match args.get(key) {
    None => Ok("merge"),
    Some(s) if s == "clean" => Ok("clean"),
    Some(s) if s == "merge" => Ok("merge"),
    _ => Err(format!("{key} 仅支持 merge 或 clean")),
  }
}

fn file_meta(path: &str, body: &[u8]) -> Value {
  let group = match path.split('/').next() {
    Some("memory") => "memory",
    Some("workspace") => "skills",
    Some("config") => "config",
    _ => "home",
  };
  json!({"path":path,"bytes":body.len(),"sha256":format!("{:x}",Sha256::digest(body)),
    "group":group,"editable":group!="config"})
}

fn file_data(args: &mut Value) -> Result<Vec<u8>, String> {
  let fields = args.as_object_mut().ok_or("无效文件参数")?;
  match (fields.remove("text"), fields.remove("base64")) {
    (Some(Value::String(text)), None) => Ok(text.into_bytes()),
    (None, Some(Value::String(encoded))) => STANDARD
      .decode(encoded)
      .map_err(|_| "文件 base64 编码无效".into()),
    _ => Err("请提供且仅提供 text 或 base64 字符串".into()),
  }
}

fn snapshot_item(row: &Value) -> Value {
  let e = &row["employee"];
  let files = e["files"].as_object();
  let mut bytes: usize = files
    .into_iter()
    .flat_map(|f| f.values())
    .filter_map(Value::as_str)
    .map(str::len)
    .sum();
  let binary = e["binaryFiles"].as_object();
  for encoded in binary
    .into_iter()
    .flat_map(|m| m.values())
    .filter_map(Value::as_str)
  {
    bytes += encoded.len() / 4 * 3 - encoded.chars().rev().take_while(|c| *c == '=').count();
  }
  json!({"id":row["snapshotId"],"created_at":row["createdAt"],"version":e["revision"],
    "files":files.map_or(0,|f|f.len())+binary.map_or(0,|f|f.len()),"bytes":bytes,"account":e["accountId"],"reason":"local_backup"})
}

fn swap_item(before: &Value, after: &Value) -> Value {
  // Both values are available at commit time. Deriving the ID avoids a second lookup after
  // a successful write and scopes a revision to this employee, even after pruning.
  let id = format!(
    "{}:{}",
    before["id"].as_str().unwrap_or_default(),
    before["revision"]
  );
  json!({"id":id,"from_account":before["accountId"],"to_account":after["accountId"],
    "status":"done","ended_at":after["updatedAt"],"version":after["revision"]})
}

fn swaps(current: &Value, rows: &[Value]) -> Vec<Value> {
  // Desktop snapshots are pre-images, newest first. They record committed binding changes
  // (including restores and undos), not failed attempts or the historical merge mode.
  let mut after = current;
  let mut changes = Vec::new();
  for row in rows {
    let before = &row["employee"];
    if before["accountId"] != after["accountId"] {
      let mut item = swap_item(before, after);
      item["snapshot_id"] = row["snapshotId"].clone();
      changes.push(item);
    }
    after = before;
  }
  changes
}

async fn dispatch<F: Future<Output = Out>>(
  action: &str,
  mut args: Value,
  run: impl Fn(&'static str, Value) -> F,
) -> Out {
  if !args.is_object() {
    return Err("员工参数应为对象".into());
  }
  if action == "employee_import" {
    required(&args, "data")?;
    let mut input = json!({});
    input["data"] = args["data"].take();
    if args.get("name").is_some() {
      input["name"] = args["name"].take();
    }
    return Ok(json!({"employee":managed(&run("employee_import",input).await?)}));
  }
  let mut list = run("employee_list", json!({})).await?;
  let rows = list.as_array_mut().ok_or("无效员工列表")?;
  if action == "employee_list" {
    return Ok(json!({"employees":rows.iter().map(basic).collect::<Vec<_>>()}));
  }
  if matches!(action, "employee_create" | "employee_update") {
    let create = action == "employee_create";
    let mut input = if create {
      let name = required(&args, "name")?;
      if args.get("handle").is_none() {
        json!({"handle":make_handle(name,rows)})
      } else {
        json!({})
      }
    } else {
      if args.get("account").is_some() {
        return Err("请通过 employee_set_account 更改账号".into());
      }
      version(&resolve(rows, &args)?)
    };
    for key in ["name", "description", "avatar", "handle"] {
      if let Some(v) = args.get(key) {
        input[key] = v.clone();
      }
    }
    if let Some(account) = args.get("account") {
      input["accountId"] = account.clone();
    }
    if let Some(auto) = args.get("auto_swap") {
      input["autoSwap"] = json!(auto.as_bool().ok_or("auto_swap 必须是布尔值")?);
    }
    if args.get("swap_mode").is_some() {
      input["swapMode"] = json!(mode(&args, "swap_mode")?);
    }
    if !create
      && ![
        "name",
        "description",
        "avatar",
        "handle",
        "auto_swap",
        "swap_mode",
      ]
      .iter()
      .any(|key| args.get(*key).is_some())
    {
      return Err("没有可更新的字段".into());
    }
    drop(list);
    let mut e = run(
      if create {
        "employee_create"
      } else {
        "employee_update"
      },
      input,
    )
    .await?;
    // Desktop creation defaults to autoSwap=false. Set an explicit opt-in against the
    // returned revision only. Never retry a conflicting edit over another window's changes.
    if create && args["auto_swap"] == true && e["autoSwap"] != true {
      let mut change = version(&e);
      change["autoSwap"] = json!(true);
      e = run("employee_update", change)
        .await
        .map_err(|err| format!("员工已创建，启用自动换绑失败：{err}"))?;
    }
    return Ok(json!({"employee":managed(&e)}));
  }
  let mut e = resolve(rows, &args)?;
  drop(list);
  let mut input = version(&e);
  match action {
    "employee_get" => Ok(json!({"employee":basic(&e)})),
    "employee_delete" => {
      input["confirmName"] = json!(required(&args, "confirm_name")?);
      let deleted = run("employee_delete", input).await?;
      Ok(json!({"deleted":deleted,"id":e["id"]}))
    }
    "employee_export" => {
      let mut export = json!({"id":e["id"]});
      if args.get("snapshot_id").is_some() {
        export["snapshotId"] = json!(required(&args, "snapshot_id")?);
      }
      drop(e);
      run("employee_export", export).await
    }
    "employee_restore" => {
      input["snapshotId"] = json!(required(&args, "snapshot_id")?);
      Ok(json!({"employee":managed(&run("employee_restore",input).await?)}))
    }
    "employee_sync" => {
      input["accountId"] = e["accountId"].clone();
      input["operation"] = json!("pull");
      input["mode"] = json!("merge");
      let mut result = run("employee_remote_sync", input).await?;
      result["employee"] = managed(&result["employee"]);
      Ok(result)
    }
    "employee_files" => {
      let files = crate::employee_remote::unpack(&e)?;
      let entries: Vec<_> = files
        .iter()
        .map(|(path, bytes)| file_meta(path, bytes))
        .collect();
      Ok(json!({"files":entries,"version":e["revision"]}))
    }
    "employee_file_read" => {
      let path = required(&args, "path")?;
      let files = crate::employee_remote::unpack(&e)?;
      let mut file = file_meta(path, files.get(path).ok_or("找不到档案文件")?);
      if e["binaryFiles"][path].is_string() {
        file["encoding"] = json!("base64");
        file["base64"] = e["binaryFiles"][path].take();
      } else {
        file["encoding"] = json!("utf8");
        file["text"] = e["files"][path].take();
      }
      Ok(json!({"version":e["revision"],"file":file}))
    }
    "employee_file_write" => {
      let bytes = file_data(&mut args)?;
      let path = required(&args, "path")?;
      if path.starts_with("config/") {
        return Err("设置文件仅供备份".into());
      }
      let mut files = crate::employee_remote::unpack(&e)?;
      files.insert(path.to_owned(), bytes);
      crate::employees::check_profile(&files)?;
      let mut edit = crate::employee_remote::packed(&files);
      edit["id"] = e["id"].clone();
      edit["revision"] = e["revision"].clone();
      let result = run("employee_update", edit).await?;
      Ok(json!({"file":file_meta(path,&files[path]),"version":result["revision"]}))
    }
    "employee_set_account" | "employee_detach" => {
      input["accountId"] = if action == "employee_detach" {
        Value::Null
      } else {
        args
          .get("account")
          .ok_or("请指定 account，解绑请传 null")?
          .clone()
      };
      input["mode"] = if args.get("mode").is_some() {
        json!(mode(&args, "mode")?)
      } else {
        e["swapMode"].clone()
      };
      let after = run("employee_swap", input).await?;
      Ok(json!({"employee":managed(&after),"swap":swap_item(&e,&after)}))
    }
    "employee_snapshots" | "employee_swaps" | "employee_swap_undo" | "employee_swap_retry" => {
      let history = run("employee_snapshots", json!({"id":e["id"]})).await?;
      let rows = history.as_array().ok_or("无效员工快照")?;
      // List and snapshots use separate desktop calls. Never reconstruct a transition across a race.
      let last = rows
        .first()
        .map(|row| &row["employee"]["revision"])
        .and_then(Value::as_u64)
        .unwrap_or(0);
      if last.checked_add(1) != e["revision"].as_u64() {
        return Err("员工档案已变化，请刷新后重试".into());
      }
      if action == "employee_snapshots" {
        return Ok(json!({"snapshots":rows.iter().map(snapshot_item).collect::<Vec<_>>()}));
      }
      let changes = swaps(&e, rows);
      drop(history);
      if action == "employee_swaps" {
        return Ok(json!({"swaps":changes}));
      }
      let id = required(&args, "swap_id")?;
      let index = changes
        .iter()
        .position(|s| s["id"] == id)
        .ok_or("没有该员工的换绑记录")?;
      let swap = &changes[index];
      let after = if action == "employee_swap_undo" {
        if index != 0 {
          return Err("只能撤销最近一次换绑".into());
        }
        run("employee_undo", input).await?
      } else {
        let retry_mode = mode(&args, "mode")?;
        if e["accountId"] == swap["to_account"] {
          return Ok(json!({"employee":managed(&e),"swap":swap,"replayed":true}));
        }
        if e["accountId"] != swap["from_account"] {
          return Err("当前绑定与原换绑起点不符".into());
        }
        input["accountId"] = swap["to_account"].clone();
        input["mode"] = json!(retry_mode);
        run("employee_swap", input).await?
      };
      Ok(json!({"employee":managed(&after),"swap":swap_item(&e,&after)}))
    }
    _ => Err("未知员工工具".into()),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::{future::ready, path::Path};
  use tempfile::tempdir;

  // Same desktop commands and SQLite schema, with synthetic IDs instead of live sessions.
  async fn call(root: &Path, tool: &str, args: Value) -> Out {
    dispatch(tool, args, |action, input| {
      ready(crate::employees::handle(root, action, input))
    })
    .await
  }

  async fn create(root: &Path) -> Value {
    call(
      root,
      "employee_create",
      json!({"name":"测试编辑","handle":"editor","account":"test-a","auto_swap":true}),
    )
    .await
    .unwrap()
  }

  #[test]
  fn account_ids_win_and_duplicate_aliases_are_rejected() {
    let rows = [("test-a", "Demo"), ("test-b", "demo"), ("test-c", "test-a")];
    assert_eq!(account_id(rows.into_iter(), "test-a").unwrap(), "test-a");
    assert!(account_id(rows.into_iter(), "demo").is_err());
    assert!(account_id(rows.into_iter(), "unknown").is_err());
    assert_eq!(
      account_id(rows[..1].iter().copied(), "demo").unwrap(),
      "test-a"
    );
  }

  #[tokio::test]
  async fn read_scope_exposes_only_basic_fields_and_prevents_ambiguous_edits() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let result = create(root).await;
    assert_eq!(result["employee"]["auto_swap"], true);
    let id = &result["employee"]["id"];
    call(
      root,
      "employee_file_write",
      json!({"employee":id,"path":"USER.md","text":"private-marker"}),
    )
    .await
    .unwrap();
    let list = call(root, "employee_list", json!({})).await.unwrap();
    for key in [id.clone(), json!("@EDITOR"), json!("测试编辑")] {
      let detail = call(root, "employee_get", json!({"employee":key}))
        .await
        .unwrap();
      assert_eq!(list["employees"][0], detail["employee"]);
      assert_eq!(detail["employee"]["has_account"], true);
      for hidden in ["files", "USER.md", "private-marker", "test-a", "accountId"] {
        assert!(!detail.to_string().contains(hidden));
      }
    }
    let second = call(root, "employee_create", json!({"name":"editor"}))
      .await
      .unwrap();
    assert_eq!(second["employee"]["handle"], "editor-2");
    assert!(call(
      root,
      "employee_update",
      json!({"employee":"editor","description":"ambiguous"})
    )
    .await
    .is_err());
    let updated = call(
      root,
      "employee_update",
      json!({"employee":id,"auto_swap":false,"description":"新稿"}),
    )
    .await
    .unwrap();
    assert_eq!(updated["employee"]["auto_swap"], false);
    assert_eq!(updated["employee"]["description"], "新稿");
    assert!(call(
      root,
      "employee_delete",
      json!({"employee":id,"confirm_name":"editor"})
    )
    .await
    .is_err());
    let deleted = call(
      root,
      "employee_delete",
      json!({"employee":id,"confirm_name":"测试编辑"}),
    )
    .await
    .unwrap();
    assert_eq!(deleted, json!({"deleted":true,"id":id}));
  }

  #[tokio::test]
  async fn text_and_base64_are_revision_checked_and_preserve_other_files() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let created = create(root).await;
    let rev = &created["employee"]["revision"];
    let written = call(
      root,
      "employee_file_write",
      json!({"employee":"editor","path":"SOUL.md","text":"正文","revision":rev}),
    )
    .await
    .unwrap();
    assert_eq!(written["file"]["bytes"], 6);
    for invalid in [
      json!({"text":"old","revision":rev}),
      json!({"text":"x","base64":"eA=="}),
      json!({"base64":"/w=="}),
      json!({"base64":"!"}),
      json!({"text":"x","path":"memory/../x"}),
      json!({"text":"x","path":"config/home.yaml"}),
      json!({}),
    ] {
      let mut args = json!({"employee":"editor","path":"SOUL.md"});
      args
        .as_object_mut()
        .unwrap()
        .extend(invalid.as_object().unwrap().clone());
      assert!(call(root, "employee_file_write", args).await.is_err());
    }
    let path = "memory/topics/测试.md";
    call(
      root,
      "employee_file_write",
      json!({"employee":"editor","path":path,"base64":STANDARD.encode("笔记")}),
    )
    .await
    .unwrap();
    let files = call(root, "employee_files", json!({"employee":"editor"}))
      .await
      .unwrap();
    assert_eq!(files["files"].as_array().unwrap().len(), 2);
    assert!(!files.to_string().contains("笔记"));
    let asset = "workspace/custom-skills/paint/logo.bin";
    call(
      root,
      "employee_file_write",
      json!({"employee":"editor","path":asset,"base64":"AP8="}),
    )
    .await
    .unwrap();
    let binary = call(
      root,
      "employee_file_read",
      json!({"employee":"editor","path":asset}),
    )
    .await
    .unwrap();
    assert_eq!(binary["file"]["base64"], "AP8=");
    assert_eq!(binary["file"]["bytes"], 2);
    for (name, body) in [("SOUL.md", "正文"), (path, "笔记")] {
      let read = call(
        root,
        "employee_file_read",
        json!({"employee":"editor","path":name}),
      )
      .await
      .unwrap();
      assert_eq!(read["file"]["text"], body);
      assert_eq!(
        read["file"]["sha256"],
        format!("{:x}", Sha256::digest(body))
      );
    }
  }

  #[tokio::test]
  async fn snapshot_export_round_trips_and_sync_never_claims_local_success() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    create(root).await;
    let args = json!({"employee":"editor"});
    call(
      root,
      "employee_file_write",
      json!({"employee":"editor","path":"SOUL.md","text":"初稿"}),
    )
    .await
    .unwrap();
    assert!(call(root, "employee_sync", args.clone()).await.is_err());
    call(
      root,
      "employee_update",
      json!({"employee":"editor","swap_mode":"clean"}),
    )
    .await
    .unwrap();
    let history = call(root, "employee_snapshots", args.clone())
      .await
      .unwrap();
    assert!(!history.to_string().contains("初稿"));
    let sid = &history["snapshots"][0]["id"];

    let target = json!({"employee":"editor","snapshot_id":sid});
    call(
      root,
      "employee_file_write",
      json!({"employee":"editor","path":"SOUL.md","text":"改稿"}),
    )
    .await
    .unwrap();
    let mut backup = call(root, "employee_export", target.clone()).await.unwrap();
    assert_ne!(backup, call(root, "employee_export", args).await.unwrap());
    backup["name"] = json!("导入档案");
    let imported = call(root, "employee_import", backup).await.unwrap();
    assert_eq!(imported["employee"]["has_account"], false);
    assert!(call(
      root,
      "employee_restore",
      json!({"employee":"导入档案","snapshot_id":sid})
    )
    .await
    .is_err());
    call(root, "employee_restore", target).await.unwrap();
    for key in ["editor", "导入档案"] {
      let output = call(
        root,
        "employee_file_read",
        json!({"employee":key,"path":"SOUL.md"}),
      )
      .await
      .unwrap();
      assert_eq!(output["file"]["text"], "初稿");
    }
  }

  #[tokio::test]
  async fn swap_undo_and_retry_use_owned_history_and_recheck_the_target() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    create(root).await;
    let who = json!({"employee":"editor"});
    let changed = call(
      root,
      "employee_set_account",
      json!({"employee":"editor","account":"test-b","mode":"clean"}),
    )
    .await
    .unwrap();
    let id = &changed["swap"]["id"];
    let swap = json!({"employee":"editor","swap_id":id});
    let history = call(root, "employee_swaps", who.clone()).await.unwrap();
    assert_eq!(history["swaps"][0]["id"], *id);
    assert_eq!(history["swaps"][0]["from_account"], "test-a");
    assert_eq!(history["swaps"][0]["to_account"], "test-b");
    assert_eq!(history["swaps"].as_array().unwrap().len(), 1);
    let same = call(root, "employee_swap_retry", swap.clone())
      .await
      .unwrap();
    assert_eq!(same["replayed"], true);
    assert_eq!(same["employee"], changed["employee"]);
    let undone = call(root, "employee_swap_undo", swap.clone())
      .await
      .unwrap();
    assert_eq!(undone["employee"]["account"], "test-a");
    call(
      root,
      "employee_create",
      json!({"name":"Other","account":"test-b"}),
    )
    .await
    .unwrap();
    assert!(call(root, "employee_swap_retry", swap.clone())
      .await
      .is_err());
    assert!(call(
      root,
      "employee_swap_retry",
      json!({"employee":"Other","swap_id":id})
    )
    .await
    .is_err());
    call(root, "employee_detach", json!({"employee":"Other"}))
      .await
      .unwrap();
    let retried = call(root, "employee_swap_retry", swap.clone())
      .await
      .unwrap();
    assert_eq!(retried["employee"]["account"], "test-b");
    assert!(call(root, "employee_swap_undo", swap).await.is_err());
    assert!(call(root, "employee_set_account", who.clone())
      .await
      .is_err());
    let loose = call(
      root,
      "employee_set_account",
      json!({"employee":"editor","account":null}),
    )
    .await
    .unwrap();
    assert_eq!(loose["employee"]["has_account"], false);
  }

  #[tokio::test]
  async fn desktop_rejection_propagates_without_retrying_or_mutating() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    create(root).await;
    let result = dispatch(
      "employee_set_account",
      json!({"employee":"editor","account":"test-b"}),
      |cmd, args| {
        ready(crate::employees::checked(root, cmd, args, |_, _| {
          Err("账号忙碌".into())
        }))
      },
    )
    .await;
    assert_eq!(result.unwrap_err(), "账号忙碌");
    let history = call(root, "employee_swaps", json!({"employee":"editor"}))
      .await
      .unwrap();
    assert_eq!(history, json!({"swaps":[]}));
  }
}
