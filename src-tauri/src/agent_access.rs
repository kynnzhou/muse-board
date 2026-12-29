//! Local, manager-only administration. The MCP bridge must check scope before dispatch,
//! and pass only the canonical operation name and outcome to log().
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
  path::Path,
  time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const LIMIT: i64 = 60;
const WINDOW_MS: i64 = 60_000;
const PREFIX: &str = "mbk_";
const SCOPES: [&str; 3] = ["read", "generate", "staff"];

#[path = "agent_oauth.rs"]
pub(crate) mod oauth;

/// Unknown permissions fail closed on either side of the check.
pub fn allows(scope: &str, required: &str) -> bool {
  let rank = |s: &str| SCOPES.iter().position(|&v| v == s);
  matches!((rank(scope),rank(required)), (Some(have),Some(need)) if have >= need)
}

fn now() -> i64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .unwrap_or_default()
    .as_millis() as i64
}

fn db(root: &Path) -> rusqlite::Result<Connection> {
  let conn = Connection::open(root.join("agent-access.sqlite3"))?;
  conn.execute_batch(
    "PRAGMA foreign_keys=ON;
     CREATE TABLE IF NOT EXISTS clients(
       id TEXT PRIMARY KEY, name TEXT NOT NULL, scope TEXT NOT NULL,
       digest BLOB UNIQUE, created INTEGER NOT NULL, revoked INTEGER, last_used INTEGER
     );
     CREATE TABLE IF NOT EXISTS hits(client TEXT NOT NULL REFERENCES clients(id), at INTEGER NOT NULL);
     CREATE INDEX IF NOT EXISTS hits_by_client ON hits(client,at);
     CREATE TABLE IF NOT EXISTS grants(
       client TEXT PRIMARY KEY REFERENCES clients(id), app TEXT NOT NULL, issuer TEXT NOT NULL,
       expires INTEGER NOT NULL, refresh BLOB UNIQUE, deadline INTEGER NOT NULL
     );
     CREATE TABLE IF NOT EXISTS audit(
       client TEXT NOT NULL REFERENCES clients(id), operation TEXT NOT NULL,
       success INTEGER NOT NULL, at INTEGER NOT NULL
     );",
  )?;
  Ok(conn)
}

// Project only the port and enabled flag. Never bring the shared MCP token into this module.
fn endpoint(root: &Path) -> Option<(u16, bool)> {
  let conn =
    Connection::open_with_flags(root.join("accounts.db"), OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
  conn
    .query_row(
      "SELECT json_extract(payload,'$.localMcp.port'), json_extract(payload,'$.localMcp.enabled')
       FROM state WHERE owner='' AND id='settings'",
      [],
      |r| Ok((r.get::<_, u16>(0)?, r.get::<_, bool>(1)?)),
    )
    .ok()
    .filter(|(port, _)| *port >= 1024)
}

fn record(
  conn: &Connection,
  id: &str,
  operation: &str,
  success: bool,
  at: i64,
) -> rusqlite::Result<()> {
  conn.execute(
    "INSERT INTO audit(client,operation,success,at) VALUES(?1,?2,?3,?4)",
    params![id, operation, success, at],
  )?;
  conn.execute(
    "DELETE FROM audit WHERE rowid <= (SELECT max(rowid)-1000 FROM audit)",
    [],
  )?;
  Ok(())
}

fn manage(root: &Path, action: &str, args: Value) -> Result<Value, Box<dyn std::error::Error>> {
  if !args.is_object() {
    return Err("连接设置参数应为对象".into());
  }
  std::fs::create_dir_all(root)?;
  let mut conn = db(root)?;
  match action {
    "access_pending" | "access_decide" => oauth::desktop(root, action, &args),
    "access_create" => {
      let name = args["name"].as_str().unwrap_or("").trim();
      let scope = args["scope"].as_str().unwrap_or("");
      if name.is_empty()
        || name.chars().count() > 60
        || name.contains(char::is_control)
        || name.contains(PREFIX)
      {
        return Err("请填写 1 至 60 字的调用方名称，不要包含密钥".into());
      }
      if !SCOPES.contains(&scope) {
        return Err("无效的访问权限".into());
      }
      let id = format!("agent_{}", Uuid::new_v4().simple());
      let mut bytes = [0u8; 32];
      OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| "无法生成安全密钥")?;
      let key = format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes));
      let digest = Sha256::digest(key.as_bytes());
      let at = now();
      let tx = conn.transaction()?;
      tx.execute(
        "INSERT INTO clients(id,name,scope,digest,created) VALUES(?1,?2,?3,?4,?5)",
        params![id, name, scope, &digest[..], at],
      )?;
      record(&tx, &id, "access_create", true, at)?;
      tx.commit()?;
      Ok(json!({"id":id,"name":name,"scope":scope,"createdAt":at,"key":key}))
    }
    "access_revoke" => {
      let id = args["id"].as_str().ok_or("缺少调用方编号")?;
      let tx = conn.transaction()?;
      let at = now();
      if tx.execute(
        "UPDATE clients SET revoked=?2,digest=NULL WHERE id=?1 AND revoked IS NULL",
        params![id, at],
      )? != 1
      {
        return Err("密钥不存在或已撤销，请刷新列表".into());
      }
      tx.execute("DELETE FROM hits WHERE client=?1", [id])?;
      tx.execute("UPDATE grants SET refresh=NULL WHERE client=?1", [id])?;
      record(&tx, id, "access_revoke", true, at)?;
      tx.commit()?;
      Ok(json!(true))
    }
    "access_list" => {
      let mut stmt = conn.prepare(
        "SELECT id,name,scope,created,revoked,last_used,issuer,expires,deadline FROM clients c LEFT JOIN grants g ON g.client=c.id ORDER BY c.rowid DESC",
      )?;
      let clients=stmt.query_map([],|r| Ok(json!({
        "id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"scope":r.get::<_,String>(2)?,
        "createdAt":r.get::<_,i64>(3)?,"revokedAt":r.get::<_,Option<i64>>(4)?,"lastUsedAt":r.get::<_,Option<i64>>(5)?,
        "issuer":r.get::<_,Option<String>>(6)?,"expiresAt":r.get::<_,Option<i64>>(7)?,"refreshUntil":r.get::<_,Option<i64>>(8)?
      })))?.collect::<rusqlite::Result<Vec<_>>>()?;
      let config = endpoint(root);
      Ok(json!({"clients":clients,"limitPerMinute":LIMIT,
        "endpoint":config.map(|(port,_)|format!("http://127.0.0.1:{port}/mcp")),
        "enabled":config.map(|(_,enabled)|enabled)}))
    }
    "access_audit" => {
      let mut stmt = conn
        .prepare("SELECT client,operation,success,at FROM audit ORDER BY rowid DESC LIMIT 100")?;
      let rows=stmt.query_map([],|r| Ok(json!({
        "id":r.get::<_,String>(0)?,"operation":r.get::<_,String>(1)?,"success":r.get::<_,bool>(2)?,"at":r.get::<_,i64>(3)?
      })))?.collect::<rusqlite::Result<Vec<_>>>()?;
      Ok(Value::Array(rows))
    }
    _ => Err("未知的连接设置操作".into()),
  }
}

pub fn handle(root: &Path, action: &str, args: Value) -> Result<Value, String> {
  manage(root, action, args).map_err(|err| {
    if err.is::<rusqlite::Error>() || err.is::<std::io::Error>() {
      "无法读写本机连接设置，请稍后重试".into()
    } else {
      err.to_string()
    }
  })
}

#[cfg(test)]
fn admit(root: &Path, token: &str, at: i64) -> rusqlite::Result<Option<(String, String)>> {
  admit_at(root, token, at, "")
}

fn admit_at(root: &Path, token: &str, at: i64, issuer: &str) -> rusqlite::Result<Option<(String, String)>> {
  if token.len() != PREFIX.len() + 43 || !token.starts_with(PREFIX) {
    return Ok(None);
  }
  let mut conn = db(root)?;
  let digest = Sha256::digest(token.as_bytes());
  // Serialize revocations and quota reservations, including requests from other processes.
  let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
  let found = tx
    .query_row(
      "SELECT id,scope FROM clients c LEFT JOIN grants g ON g.client=c.id WHERE digest=?1 AND revoked IS NULL AND (g.client IS NULL OR (g.issuer=?2 AND g.expires>?3))",
      params![&digest[..],issuer,at],
      |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )
    .optional()?;
  let Some((id, scope)) = found else {
    return Ok(None);
  };
  if !allows(&scope, "read") {
    return Ok(None);
  }
  tx.execute(
    "DELETE FROM hits WHERE client=?1 AND at<=?2",
    params![id, at - WINDOW_MS],
  )?;
  let used: i64 = tx.query_row("SELECT count(*) FROM hits WHERE client=?1", [&id], |r| {
    r.get(0)
  })?;
  if used >= LIMIT {
    // Collapse repeated denials so a busy caller cannot evict the entire audit history.
    let recent: bool = tx.query_row(
      "SELECT EXISTS(SELECT 1 FROM audit WHERE client=?1 AND operation='rate_limit' AND at>?2)",
      params![id, at - WINDOW_MS],
      |r| r.get(0),
    )?;
    if !recent {
      record(&tx, &id, "rate_limit", false, at)?;
    }
    tx.commit()?;
    return Ok(None);
  }
  tx.execute("INSERT INTO hits(client,at) VALUES(?1,?2)", params![id, at])?;
  tx.execute(
    "UPDATE clients SET last_used=?2 WHERE id=?1",
    params![id, at],
  )?;
  tx.commit()?;
  Ok(Some((id, scope)))
}

pub fn active(root: &Path, id: &str) -> bool {
  db(root).and_then(|conn|conn.query_row("SELECT EXISTS(SELECT 1 FROM clients c LEFT JOIN grants g ON g.client=c.id WHERE id=?1 AND revoked IS NULL AND scope IN ('generate','staff') AND (g.client IS NULL OR g.expires>?2))",params![id,now()],|row|row.get(0))).unwrap_or(false)
}

#[cfg(test)]
pub fn authenticate(root: &Path, token: &str) -> Option<(String, String)> {
  admit(root, token, now()).ok().flatten()
}

pub fn authenticate_at(root: &Path, token: &str, issuer: &str) -> Option<(String, String)> {
  admit_at(root, token, now(), issuer).ok().flatten()
}

pub fn log(root: &Path, id: &str, operation: &str, success: bool) {
  // The audit API accepts identifiers, never raw JSON-RPC requests, headers or query strings.
  let safe = !operation.is_empty()
    && operation.len() <= 80
    && !operation.contains(PREFIX)
    && operation
      .bytes()
      .all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b));
  let operation = if safe { operation } else { "redacted" };
  let Ok(mut conn) = db(root) else { return };
  let Ok(tx) = conn.transaction() else { return };
  if record(&tx, id, operation, success, now()).is_ok() {
    let _ = tx.commit();
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use tempfile::tempdir;

  fn create(root: &Path, scope: &str) -> (String, String) {
    let result = handle(
      root,
      "access_create",
      json!({"name":"示例客户端","scope":scope}),
    )
    .unwrap();
    (
      result["id"].as_str().unwrap().to_owned(),
      result["key"].as_str().unwrap().to_owned(),
    )
  }

  #[test]
  fn permissions_are_cumulative_and_unknown_values_fail_closed() {
    let dir = tempdir().unwrap();
    for (i, scope) in SCOPES.iter().enumerate() {
      let (id, key) = create(dir.path(), scope);
      assert_eq!(
        authenticate(dir.path(), &key),
        Some((id, scope.to_string()))
      );
      for (j, need) in SCOPES.iter().enumerate() {
        assert_eq!(allows(scope, need), i >= j)
      }
      assert!(!allows(scope, "admin"));
    }
    assert!(!allows("admin", "read"));
    for args in [
      json!({"name":"test","scope":"admin"}),
      json!({"name":" ","scope":"staff"}),
      json!({"name":"x"}),
      json!({"name":"mbk_test","scope":"read"}),
    ] {
      assert!(handle(dir.path(), "access_create", args).is_err());
    }
    assert!(handle(dir.path(), "access_get_key", json!({})).is_err());
  }

  #[test]
  fn secrets_never_return_in_lists_audit_or_storage_and_revocation_is_isolated() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let (id, key) = create(root, "staff");
    let (other, second) = create(root, "read");
    assert_ne!(key, second);
    assert_ne!(id, other);
    assert_eq!(authenticate(root, ""), None);
    assert_eq!(
      authenticate(root, &format!("{PREFIX}{}", "x".repeat(43))),
      None
    );
    assert_eq!(authenticate(root, &key), Some((id.clone(), "staff".into())));
    log(root, &id, "employee_list", true);
    log(root, &id, "tools/call?private=example", false);
    log(root, &id, &key, false);
    log(root, "missing", "untrusted", true);
    assert_eq!(
      handle(root, "access_revoke", json!({"id":id})).unwrap(),
      true
    );
    assert_eq!(authenticate(root, &key), None);
    assert_eq!(authenticate(root, &second), Some((other, "read".into())));
    let list = handle(root, "access_list", json!({})).unwrap();
    let audit = handle(root, "access_audit", json!({})).unwrap();
    assert_eq!(list["clients"].as_array().unwrap().len(), 2);
    assert!(list["clients"][1]["revokedAt"].is_number());
    assert_eq!(audit[0]["operation"], "access_revoke");
    assert_eq!(audit[1]["operation"], "redacted");
    assert_eq!(audit[2]["operation"], "redacted");
    assert_eq!(audit[3]["operation"], "employee_list");
    assert_eq!(audit[3]["success"], true);
    let raw = std::fs::read(root.join("agent-access.sqlite3")).unwrap();
    for text in [
      list.to_string(),
      audit.to_string(),
      String::from_utf8_lossy(&raw).into_owned(),
    ] {
      for word in [
        key.as_str(),
        second.as_str(),
        "private=example",
        "untrusted",
      ] {
        assert!(!text.contains(word))
      }
    }
    assert!(!list.to_string().contains("digest"));
  }

  #[test]
  fn concurrent_reservations_share_one_rolling_window_per_caller() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let (_, key) = create(root, "generate");
    let (_, second) = create(root, "read");
    let start = 120_000;
    for i in 0..LIMIT - 1 {
      assert!(admit(root, &key, start + i).unwrap().is_some());
    }
    std::thread::scope(|threads| {
      let workers: Vec<_> = (0..4)
        .map(|_| threads.spawn(|| admit(root, &key, start + 100).unwrap().is_some()))
        .collect();
      assert_eq!(
        workers
          .into_iter()
          .map(|t| t.join().unwrap())
          .filter(|ok| *ok)
          .count(),
        1
      );
    });
    assert!(admit(root, &second, start + 200).unwrap().is_some());
    assert!(admit(root, &key, start + WINDOW_MS - 1).unwrap().is_none());
    assert!(admit(root, &key, start + WINDOW_MS).unwrap().is_some());
    assert!(admit(root, &key, start + WINDOW_MS).unwrap().is_none());
    let audit = handle(root, "access_audit", json!({})).unwrap();
    assert_eq!(
      audit
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["operation"] == "rate_limit")
        .count(),
      1
    );
  }

  #[test]
  fn endpoint_reads_only_existing_local_settings() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let path = root.join("accounts.db");
    assert!(handle(root, "access_list", json!({})).unwrap()["endpoint"].is_null());
    assert!(!path.exists());
    let settings = Connection::open(path).unwrap();
    settings
      .execute_batch("CREATE TABLE state(owner TEXT,id TEXT,payload TEXT)")
      .unwrap();
    settings
      .execute(
        "INSERT INTO state VALUES('','settings',?1)",
        [json!({"localMcp":{"enabled":true,"port":23123,"token":"not-for-ui"}}).to_string()],
      )
      .unwrap();
    let response = handle(root, "access_list", json!({})).unwrap();
    assert_eq!(response["endpoint"], "http://127.0.0.1:23123/mcp");
    assert_eq!(response["enabled"], true);
    assert!(!response.to_string().contains("not-for-ui"));
  }
}
