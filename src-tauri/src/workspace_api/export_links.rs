//! A listener owns its download tickets. Only the frozen archive and issuer ID are retained.
use super::{string, Out};
use crate::{agent_access, storage::now_ms};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde_json::{json, Value};
use std::{
  collections::HashMap,
  io::Cursor,
  path::Path,
  sync::{Arc, Mutex},
  time::{Duration, Instant},
};

const TTL: u64 = 600;
const MAX_BYTES: usize = 128 * 1024 * 1024;
const MAX_LINKS: usize = 128;

struct Ticket {
  issuer: String,
  expires: u64,
  deadline: Instant,
  zip: Arc<Vec<u8>>,
}

impl Ticket {
  fn live(&self, now: u64) -> bool {
    now < self.expires && Instant::now() < self.deadline
  }
}

#[derive(Debug, PartialEq)]
pub(super) enum DownloadError {
  Invalid,
  Limited,
  Unavailable,
}

#[derive(Default)]
pub(crate) struct ExportLinks(Mutex<HashMap<String, Ticket>>);

impl ExportLinks {
  pub(crate) fn prune(&self) {
    let now = now_ms() / 1000;
    if let Ok(mut tickets) = self.0.lock() {
      tickets.retain(|_, t| t.live(now));
    }
  }

  pub(super) fn issue(
    &self,
    origin: &str,
    issuer: &str,
    employee: &Value,
    snapshot: Option<&str>,
    zip: Vec<u8>,
  ) -> Out {
    let id = string(employee, "id")?;
    let files = zip::ZipArchive::new(Cursor::new(&zip))
      .map_err(|_| "无效备份")?
      .file_names()
      .filter(|p| p.starts_with("files/") && !p.ends_with('/'))
      .count();
    let expires = now_ms() / 1000 + TTL;
    let timestamp: String = Connection::open_in_memory()
      .and_then(|db| {
        db.query_row(
          "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?1,'unixepoch')",
          [expires],
          |r| r.get(0),
        )
      })
      .map_err(|_| "无法计算链接有效期")?;
    // A random capability indexes the exact request target. Changing any field invalidates it.
    let mut nonce = [0u8; 32];
    OsRng
      .try_fill_bytes(&mut nonce)
      .map_err(|_| "无法生成下载链接")?;
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query
      .append_pair("exp", &expires.to_string())
      .append_pair("kid", issuer)
      .append_pair("sig", &URL_SAFE_NO_PAD.encode(nonce));
    if let Some(sid) = snapshot {
      query.append_pair("snapshot", sid);
    }
    let target = format!("/v1/employees/{id}/export?{}", query.finish());
    let url = format!("{origin}{target}");
    self.prune();
    let mut tickets = self.0.lock().map_err(|_| "下载服务不可用")?;
    if tickets.len() >= MAX_LINKS
      || tickets.values().map(|t| t.zip.len()).sum::<usize>() + zip.len() > MAX_BYTES
    {
      return Err("导出链接容量已满，请稍后重试或直接下载 ZIP".into());
    }
    tickets.insert(
      target,
      Ticket {
        issuer: issuer.to_owned(),
        expires,
        deadline: Instant::now() + Duration::from_secs(TTL),
        zip: Arc::new(zip),
      },
    );
    Ok(json!({"download_url":url, "download_expires_at":timestamp,
      "employee":{"id":id,"handle":employee["handle"],"name":employee["name"]}, "files":files}))
  }

  pub(super) fn download(&self, root: &Path, target: &str) -> Result<Arc<Vec<u8>>, DownloadError> {
    use DownloadError::*;
    let (issuer, zip) = {
      let tickets = self.0.lock().map_err(|_| Unavailable)?;
      let ticket = tickets
        .get(target)
        .filter(|t| t.live(now_ms() / 1000))
        .ok_or(Invalid)?;
      (ticket.issuer.clone(), Arc::clone(&ticket.zip))
    };
    match reserve(root, &issuer).map_err(|_| Unavailable)? {
      None => return Err(Invalid),
      Some(false) => return Err(Limited),
      Some(true) => {}
    }
    // A database lock can outlast the remaining lifetime of a link.
    let live = self
      .0
      .lock()
      .map_err(|_| Unavailable)?
      .get(target)
      .is_some_and(|t| t.live(now_ms() / 1000));
    agent_access::log(root, &issuer, "employee_export_download", live);
    if live {
      Ok(zip)
    } else {
      Err(Invalid)
    }
  }
}

// Share agent_access::admit's quota and revocation transaction without retaining a bearer token.
// active() also accepts generate keys, which cannot download staff archives.
fn reserve(root: &Path, issuer: &str) -> rusqlite::Result<Option<bool>> {
  let mut db = Connection::open_with_flags(
    root.join("agent-access.sqlite3"),
    OpenFlags::SQLITE_OPEN_READ_WRITE,
  )?;
  let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
  let active: bool = tx.query_row(
    "SELECT EXISTS(SELECT 1 FROM clients c LEFT JOIN grants g ON g.client=c.id WHERE id=?1 AND revoked IS NULL AND digest IS NOT NULL AND scope='staff' AND (g.client IS NULL OR g.expires>?2))",
    rusqlite::params![issuer,now_ms() as i64], |r| r.get(0))?;
  if !active {
    return Ok(None);
  }
  let at = now_ms() as i64;
  tx.execute(
    "DELETE FROM hits WHERE client=?1 AND at<=?2",
    params![issuer, at - 60_000],
  )?;
  let allowed = tx.execute(
    "INSERT INTO hits(client,at) SELECT ?1,?2 WHERE (SELECT count(*) FROM hits WHERE client=?1)<60",
    params![issuer, at],
  )? == 1;
  if allowed {
    tx.execute(
      "UPDATE clients SET last_used=?2 WHERE id=?1",
      params![issuer, at],
    )?;
  }
  tx.commit()?;
  Ok(Some(allowed))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::employees;

  fn issue(root: &Path, links: &ExportLinks) -> (Value, String) {
    let key = agent_access::handle(
      root,
      "access_create",
      json!({"scope":"staff","name":"test"}),
    )
    .unwrap();
    let employee = employees::handle(
      root,
      "employee_create",
      json!({
        "name":"Test", "handle":"writer", "files":{"SOUL.md":"old"}
      }),
    )
    .unwrap();
    let result = employees::handle(root, "employee_export", json!({"id":employee["id"]})).unwrap();
    let zip = super::super::archive(&result).unwrap();
    let link = links
      .issue(
        "http://127.0.0.1:19732",
        key["id"].as_str().unwrap(),
        &employee,
        Some("x+y &z"),
        zip.clone(),
      )
      .unwrap();
    assert_eq!(link["files"], 1);
    let target = link["download_url"]
      .as_str()
      .unwrap()
      .strip_prefix("http://127.0.0.1:19732")
      .unwrap();
    assert!(target.ends_with("&snapshot=x%2By+%26z"));
    assert_eq!(*links.download(root, target).unwrap(), zip);
    (key, target.to_owned())
  }

  #[test]
  fn link_binds_every_field_and_expires_at_the_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let links = ExportLinks::default();
    let (key, target) = issue(root, &links);
    for changed in [
      target.replace("em_", "other_"),
      target.replace("exp=", "exp=1"),
      target.replace("kid=", "kid=other"),
      target.replace("sig=", "sig=x"),
      target.split_once("&snapshot=").unwrap().0.to_owned(),
      format!("{target}&snapshot=other"),
    ] {
      assert!(links.download(root, &changed).is_err());
    }
    assert!(ExportLinks::default().download(root, &target).is_err());
    {
      let mut tickets = links.0.lock().unwrap();
      let ticket = tickets.get_mut(&target).unwrap();
      assert!(ticket.live(ticket.expires - 1));
      assert!(!ticket.live(ticket.expires));
      ticket.deadline = Instant::now();
    }
    assert!(links.download(root, &target).is_err());
    links.prune();
    assert!(links.0.lock().unwrap().is_empty());
    let audit = agent_access::handle(root, "access_audit", json!({}))
      .unwrap()
      .to_string();
    assert!(audit.contains("employee_export_download"));
    assert!(!audit.contains("sig=") && !audit.contains(key["key"].as_str().unwrap()));
  }

  #[test]
  fn downloads_share_staff_quota_and_check_current_scope_and_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let links = ExportLinks::default();
    let (key, target) = issue(root, &links);
    let db = Connection::open(root.join("agent-access.sqlite3")).unwrap();
    db.execute("UPDATE clients SET scope='generate'", [])
      .unwrap();
    assert!(links.download(root, &target).is_err());
    db.execute("UPDATE clients SET scope='staff'", []).unwrap();
    let limit = agent_access::handle(root, "access_list", json!({})).unwrap()["limitPerMinute"]
      .as_u64()
      .unwrap();
    for _ in 1..limit {
      assert!(agent_access::authenticate(root, key["key"].as_str().unwrap()).is_some());
    }
    assert_eq!(links.download(root, &target), Err(DownloadError::Limited));
    db.execute("DELETE FROM hits", []).unwrap();
    assert!(links.download(root, &target).is_ok());
    agent_access::handle(root, "access_revoke", json!({"id":key["id"]})).unwrap();
    assert!(links.download(root, &target).is_err());
  }
}
