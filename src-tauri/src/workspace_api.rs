//! The manager's shared MCP secret never grants access to this workspace API.
use crate::{
  agent_access, employee_api, media_api,
  session_manager::SessionManager,
  workspace::{self, field},
  workspace_rest, workspace_tools,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
  path::Path,
  sync::Arc,
  time::{Duration, Instant},
};
use tauri::AppHandle;
use tokio::{io::AsyncWriteExt, net::TcpStream};

mod export_links;
pub(crate) use export_links::ExportLinks;

type Out = Result<Value, String>;
struct Client<'a> {
  app: &'a AppHandle,
  mgr: &'a Arc<SessionManager>,
  root: &'a Path,
  id: &'a str,
  scope: &'a str,
  links: &'a ExportLinks,
  origin: &'a str,
}
fn string<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
  let val = field(args, key).trim();
  if val.is_empty() {
    Err(format!("缺少 {key}"))
  } else {
    Ok(val)
  }
}
fn seconds(args: &Value, key: &str, default: u64) -> Result<u64, String> {
  match args.get(key) {
    None => Ok(default),
    Some(v) => v
      .as_u64()
      .filter(|&v| v <= 120)
      .ok_or_else(|| "等待秒数应在 0 至 120 之间".into()),
  }
}
fn owns(t: &Value, caller: &str) -> bool {
  t["caller"] == caller && t["kind"] == "employee" && t["provider"] == "muse"
}
fn owned(root: &Path, caller: &str, id: &str) -> Out {
  let t = workspace::get(root, id)?;
  if !owns(&t, caller) {
    return Err("找不到任务".into());
  }
  Ok(t)
}
// Never expose the raw database body. It contains caller IDs, paths and internal errors.
fn task_view(t: &Value) -> Value {
  let files = t["assetIds"]
    .as_array()
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .map(|id| json!({"asset_id":id,"download_url":format!("/v1/assets/{id}/content")}))
    .collect::<Vec<_>>();
  json!({"id":t["id"],"code":t["id"],"title":t["title"],"status":t["status"],"employeeId":t["employeeId"],
    "employee":{"name":t["employeeName"],"id":t["employeeId"]},"parentId":t["parentId"],"createdAt":t["createdAt"],
    "prompt":t["prompt"],"turns":t["turns"],"choices":t["choices"],"result":{"text":t["result"]["content"],"files":files}})
}
fn authorized(scope: &str, action: &str, mcp: bool) -> bool {
  workspace_tools::required(action).is_some_and(|required| agent_access::allows(scope, required))
    && (!mcp
      || !matches!(
        action,
        "muse_asset_content"
          | "muse_conversation"
          | "muse_reference"
          | "muse_cancel_extend"
          | "employee_detach"
      ))
}
impl Client<'_> {
  async fn wait(&self, id: &str, timeout: u64) -> Out {
    let until = Instant::now() + Duration::from_secs(timeout);
    loop {
      let task = owned(self.root, self.id, id)?;
      let t = workspace::refresh(self.root, &self.mgr.get_snapshot().await, task)?;
      if !matches!(field(&t, "status"), "running" | "submitted") || Instant::now() >= until {
        return Ok(json!({"task":task_view(&t)}));
      }
      tokio::time::sleep(
        Duration::from_millis(500).min(until.saturating_duration_since(Instant::now())),
      )
      .await;
    }
  }
  async fn task(&self, action: &str, args: Value) -> Out {
    let employee = || workspace::employee(self.root, string(&args, "employee")?);
    if action == "task_list" {
      let emp = if args.get("employee").is_some() {
        Some(employee()?["id"].clone())
      } else {
        None
      };
      let limit = args
        .get("limit")
        .map_or(Some(50), Value::as_u64)
        .filter(|n| (1..=100).contains(n))
        .ok_or("无效分页大小")?;
      let snap = self.mgr.get_snapshot().await;
      let mut rows = Vec::new();
      let mut before = field(&args, "before");
      for t in workspace::list_for_caller(self.root, self.id)?
        .into_iter()
        .filter(|t| owns(t, self.id))
      {
        if !before.is_empty() {
          if t["id"] == before {
            before = ""
          }
          continue;
        }
        if emp.as_ref().is_some_and(|id| *id != t["employeeId"]) {
          continue;
        }
        let t = workspace::refresh(self.root, &snap, t)?;
        if args.get("status").is_none_or(|s| *s == t["status"]) {
          rows.push(task_view(&t))
        }
        if rows.len() >= limit as usize {
          break;
        }
      }
      return Ok(json!({"tasks":rows}));
    }
    let wait = seconds(&args, "wait_seconds", 0)?;
    let mut input = json!({});
    if let Some(r) = args.get("request_id") {
      input["requestId"] = r.clone()
    }
    if action == "task_create" {
      let emp = employee()?;
      input["employeeId"] = emp["id"].clone();
      input["prompt"] = json!(string(&args, "prompt")?);
      input["title"] = args["title"].clone();
      input["autonomous"] = json!(args["autonomous"] == true);
    } else {
      let id = if args.get("task").is_some() {
        string(&args, "task")?
      } else {
        string(&args, "code")?
      };
      let t = owned(self.root, self.id, id)?;
      input["id"] = json!(id);
      match action {
        "task_get" => return self.wait(id, 0).await,
        "task_wait" => return self.wait(id, seconds(&args, "timeout_seconds", 30)?).await,
        "task_reply" => {
          let message = string(&args, "message")?;
          let option = message
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .and_then(|n| t["choices"].get(n))
            .and_then(Value::as_str);
          input["message"] = json!(option.unwrap_or(message));
        }
        "task_cancel" | "task_rerun" => (),
        _ => return Err("无效任务操作".into()),
      }
    }
    let t =
      workspace::task_action(self.app, self.mgr, self.id, action, input.clone(), None).await?;
    if action == "task_cancel" {
      return self.wait(field(&input, "id"), 0).await;
    }
    self.wait(field(&t, "id"), wait).await
  }
  async fn chat(&self, mut args: Value) -> Out {
    let prompt = string(&args, "prompt")?.to_owned();
    let wait = seconds(&args, "wait_seconds", 0)?.min(50);
    args["action"] = json!("muse_chat");
    let snap = self.mgr.get_snapshot().await;
    let job = |id: &str| json!({"job_id":id,"wait_seconds":wait});
    if let Some(old) = workspace::replay(self.root, self.id, &args)? {
      return media_api::handle(
        self.app,
        self.mgr,
        self.id,
        "muse_get_job",
        job(field(&old, "id")),
      )
      .await;
    }
    let mut info = json!({"kind":"chat","prompt":prompt});
    let uid = if args.get("conversation_id").is_some() {
      let cid = string(&args, "conversation_id")?;
      let last = workspace::list_for_caller(self.root, self.id)?
        .into_iter()
        .find(|t| {
          t["kind"] == "chat"
            && t["caller"] == self.id
            && (t["id"] == cid || t["conversationId"] == cid)
        })
        .ok_or("找不到会话")?;
      let t = workspace::refresh(self.root, &snap, last)?;
      let uid = field(&t, "accountId");
      if t["status"] != "done" {
        return Err("请先核对上一轮结果".into());
      }
      workspace::original_topic(&t, &workspace::context(&snap, uid))?;
      info["conversationId"] = json!(cid);
      info["parentId"] = t["id"].clone();
      uid.to_owned()
    } else {
      let account = field(&args, "account");
      let requested = if account.is_empty() || account == "auto" {
        ""
      } else {
        let mut matches = snap
          .accounts
          .iter()
          .filter(|a| a.provider_id.is_muse() && (a.uuid == account || a.alias == account));
        let first = matches.next().ok_or("找不到 Muse 账号")?;
        if matches.next().is_some() {
          return Err("账号重名，请使用账号编号".into());
        }
        &first.uuid
      };
      crate::studio::account(&snap.accounts, &snap.cue_direct_chats, requested, false)?
    };
    let files = media_api::references(self.root, self.id, &args)?;
    info["accountId"] = json!(uid);
    let (t, _) = workspace::dispatch(
      self.app,
      self.mgr,
      self.id,
      &args,
      info,
      Some(workspace::context(&snap, &uid)),
      files,
    )
    .await?;
    media_api::handle(
      self.app,
      self.mgr,
      self.id,
      "muse_get_job",
      job(field(&t, "id")),
    )
    .await
  }
  async fn export_link(&self, mut args: Value) -> Out {
    if args.as_object().is_some_and(|args| args.keys().any(|k| !matches!(k.as_str(), "employee" | "snapshot_id"))) {
      return Err("导出仅支持 employee 和 snapshot_id".into());
    }
    if args.get("snapshot_id").is_some() && string(&args, "snapshot_id")?.chars().count() > 100 {
      return Err("快照编号最长 100 个字符".into());
    }
    // Resolve the reference once. A rename cannot redirect the export to a reused handle.
    let profile = employee_api::handle(self.app, self.mgr, "employee_get", args.clone()).await?;
    let employee = &profile["employee"];
    args["employee"] = employee["id"].clone();
    let snapshot = args["snapshot_id"].as_str().map(str::to_owned);
    let exported = employee_api::handle(self.app, self.mgr, "employee_export", args).await?;
    let zip = archive(&exported)?;
    self.links.issue(self.origin, self.id, employee, snapshot.as_deref(), zip)
  }
  async fn call(&self, action: &str, args: Value, transport: &str) -> Out {
    if !authorized(self.scope, action, transport == "MCP") || !args.is_object() {
      agent_access::log(self.root, self.id, "denied", false);
      return Err("操作无权限或参数无效".into());
    }
    let result = match action {
      "muse_status" => Ok(
        json!({"ok":true,"version":env!("CARGO_PKG_VERSION"),"key":{"id":self.id,"scope":self.scope},"sites":["muse"],"local":true}),
      ),
      "account_list" => {
        let snap = self.mgr.get_snapshot().await;
        let accounts:Vec<_>=snap.accounts.iter().filter(|a|a.provider_id.is_muse()).map(|a|json!({"id":a.uuid,"alias":a.alias,"status":a.auth_state,"group":a.group_name,"videoCooldownUntil":a.video_quota_cooldown_until_ms})).collect();
        Ok(json!({"accounts":accounts}))
      }
      "muse_chat" => self.chat(args).await,
      "muse_asset_content" => media_api::asset_content(self.root, self.id, &args),
      _ if action.starts_with("task_") => self.task(action, args).await,
      "employee_export" if transport != "GET" => self.export_link(args).await,
      _ if action.starts_with("employee_") => {
        employee_api::handle(self.app, self.mgr, action, args).await
      }
      _ => media_api::handle(self.app, self.mgr, self.id, action, args).await,
    };
    agent_access::log(self.root, self.id, action, result.is_ok());
    result
  }
}

fn archive(result: &Value) -> Result<Vec<u8>, String> {
  STANDARD.decode(string(result, "data")?).map_err(|_| "无效备份".into())
}

fn rest_body(body: &[u8], mime: &str) -> Out {
  if body.is_empty() {
    return Ok(Value::Null);
  }
  match mime.split(';').next().unwrap_or("").trim() {
    "application/json" | "" => serde_json::from_slice(body).map_err(|_| "无效的 JSON 请求".into()),
    "text/plain" | "text/markdown" => String::from_utf8(body.to_vec())
      .map(Value::String)
      .map_err(|_| "无效 UTF-8".into()),
    "application/zip"
    | "application/octet-stream"
    | "image/png"
    | "image/jpeg"
    | "image/webp"
    | "video/mp4" => Ok(Value::String(STANDARD.encode(body))),
    _ => Err("不支持的请求格式".into()),
  }
}
async fn header(stream: &mut TcpStream, status: &str, mime: &str, len: u64) -> Result<(), String> {
  let attachment = if mime == "application/zip" {
    "Content-Disposition: attachment; filename=\"employee.zip\"\r\n"
  } else {
    ""
  };
  let head=format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {len}\r\n{attachment}Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
  stream
    .write_all(head.as_bytes())
    .await
    .map_err(|e| e.to_string())
}
async fn send(
  stream: &mut TcpStream,
  status: &str,
  mime: &str,
  body: &[u8],
  head: bool,
) -> Result<(), String> {
  header(stream, status, mime, body.len() as u64).await?;
  if !head {
    stream.write_all(body).await.map_err(|e| e.to_string())?;
  }
  Ok(())
}
const JSON: &str = "application/json; charset=utf-8";
async fn rest(
  stream: &mut TcpStream,
  client: &Client<'_>,
  method: &str,
  target: &str,
  mime: &str,
  body: &[u8],
  idempotency_key: Option<&str>,
) -> Result<(), String> {
  let head = method == "HEAD";
  let mut input = if method == "PUT" && mime.split(';').next().unwrap_or("").trim() == "application/octet-stream" {
    json!({"base64":STANDARD.encode(body)})
  } else { rest_body(body, mime)? };
  // The original CLI retries POST /v1/tasks with a header instead of a JSON field.
  // Normalize before routing so both forms share validation and the same durable claim.
  if method == "POST" && target.split('?').next() == Some("/v1/tasks") {
    if let (Some(key), Some(fields)) = (idempotency_key, input.as_object_mut()) {
      if fields.get("request_id").is_some_and(|value| value != key) {
        return Err("Idempotency-Key 与 request_id 不一致".into());
      }
      fields.insert("request_id".into(), json!(key));
    }
  }
  let (action, args) = workspace_rest::route(method, target, input)?;
  let result = if action == "_response" {
    args
  } else {
    client.call(&action, args, method).await?
  };
  if action == "muse_asset_content" {
    // Only the caller-scoped asset resolver can supply a path. Do not echo it in JSON.
    let mut file = tokio::fs::File::open(string(&result, "path")?)
      .await
      .map_err(|_| "文件不可用")?;
    let len = file.metadata().await.map_err(|_| "文件不可用")?.len();
    header(stream, "200 OK", "application/octet-stream", len).await?;
    if !head {
      let _ = tokio::io::copy(&mut file, stream).await;
    }
    return Ok(());
  }
  if action == "employee_export" {
    if method == "GET" {
      return send(stream, "200 OK", "application/zip", &archive(&result)?, head).await;
    }
    // Older Board REST clients read url. MCP uses only the upstream field names.
    let mut link = result;
    link["url"] = link["download_url"].clone();
    link["requires_authorization"] = json!(false);
    return send(stream, "200 OK", JSON, link.to_string().as_bytes(), head).await;
  }
  if action == "employee_file_read" {
    if let Some(encoded) = result["file"]["base64"].as_str() {
      let bytes = STANDARD.decode(encoded).map_err(|_| "技能资源编码无效")?;
      return send(stream, "200 OK", "application/octet-stream", &bytes, head).await;
    }
    return send(
      stream,
      "200 OK",
      "text/plain; charset=utf-8",
      field(&result["file"], "text").as_bytes(),
      head,
    )
    .await;
  }
  send(stream, "200 OK", JSON, result.to_string().as_bytes(), head).await
}
async fn rpc(client: &Client<'_>, body: &[u8]) -> Out {
  let req: Value = serde_json::from_slice(body).map_err(|_| "无效的 JSON-RPC 请求")?;
  let id = &req["id"];
  let params = &req["params"];
  let result = match field(&req, "method") {
    "initialize" => {
      json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"muse-board","version":env!("CARGO_PKG_VERSION")}})
    }
    "notifications/initialized" => return Ok(Value::Null),
    "ping" => json!({}),
    "tools/list" => json!({"tools":workspace_tools::tools(client.scope)}),
    "tools/call" => {
      let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
      let name = field(params, "name");
      match client.call(name, args, "MCP").await {
        Ok(v) if name == "employee_export" => {
          let handle = field(&v["employee"], "handle");
          let text = format!("ZIP of @{handle} ({} files), link valid until {}\n{}",
            v["files"], field(&v, "download_expires_at"), field(&v, "download_url"));
          json!({"isError":false,"content":[{"type":"text","text":text},
            {"type":"resource_link","uri":v["download_url"],"name":format!("{handle}.zip"),
             "mimeType":"application/zip","description":format!("profile of {}",field(&v["employee"],"name"))}],
            "structuredContent":v})
        }
        Ok(v) => {
          json!({"isError":false,"content":[{"type":"text","text":v.to_string()}],"structuredContent":v})
        }
        Err(e) => json!({"isError":true,"content":[{"type":"text","text":e}]}),
      }
    }
    _ => {
      return Ok(
        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
      )
    }
  };
  Ok(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
pub async fn serve(
  stream: &mut TcpStream,
  app: &AppHandle,
  mgr: &Arc<SessionManager>,
  links: &ExportLinks,
  origin: &str,
  token: &str,
  line: &str,
  mime: &str,
  body: &[u8],
  idempotency_key: Option<&str>,
) -> Result<(), String> {
  let mut parts = line.split_whitespace();
  let method = parts.next().unwrap_or("");
  let target = parts.next().unwrap_or("");
  let head = method == "HEAD";
  let root = mgr.app_data_dir().await;
  // Link requests must never fall back to exporting the current profile, even with a bearer.
  if workspace_rest::is_export_link(method, target) {
    use export_links::DownloadError;
    let (status, error) = match links.download(&root, target) {
      Ok(zip) => return send(stream, "200 OK", "application/zip", &zip, false).await,
      Err(DownloadError::Invalid) => ("403 Forbidden", "download_expired"),
      Err(DownloadError::Limited) => ("429 Too Many Requests", "rate_limited"),
      Err(DownloadError::Unavailable) => ("503 Service Unavailable", "download_unavailable"),
    };
    return send(stream, status, JSON, json!({"error":error}).to_string().as_bytes(), false).await;
  }
  let Some((id, scope)) = agent_access::authenticate_at(&root, token, origin) else {
    if target == "/mcp" {
      return stream.write_all(agent_access::oauth::challenge(origin).as_bytes()).await.map_err(|e|e.to_string());
    }
    return send(stream, "401 Unauthorized", JSON, br#"{"error":"unauthorized or rate limited"}"#, head).await;
  };
  let c = Client {
    app,
    mgr,
    root: &root,
    id: &id,
    scope: &scope,
    links,
    origin,
  };
  let result = if target.starts_with("/v1/") {
    rest(stream, &c, method, target, mime, body, idempotency_key).await
  } else if target == "/mcp" && method == "POST" {
    match rpc(&c, body).await {
      Ok(Value::Null) => send(stream, "202 Accepted", JSON, b"", false).await,
      Ok(reply) => send(stream, "200 OK", JSON, reply.to_string().as_bytes(), false).await,
      Err(e) => Err(e),
    }
  } else {
    return send(stream, "404 Not Found", JSON, b"{}", head).await;
  };
  if let Err(e) = result {
    let status = if e == "操作无权限或参数无效" {
      "403 Forbidden"
    } else {
      "400 Bad Request"
    };
    send(
      stream,
      status,
      JSON,
      json!({"error":e}).to_string().as_bytes(),
      head,
    )
    .await?;
  }
  Ok(())
}
#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn keys_do_not_grant_legacy_or_transport_only_tools() {
    for scope in ["read", "generate", "staff"] {
      for action in [
        "diehao_list_tasks",
        "desktop_screenshot",
        "access_create",
        "muse_asset_content",
        "employee_detach",
      ] {
        assert!(!authorized(scope, action, true))
      }
      assert!(authorized(scope, "muse_asset_content", false));
      assert_eq!(authorized(scope, "task_create", true), scope != "read");
      assert_eq!(
        authorized(scope, "employee_export", false),
        scope == "staff"
      );
    }
  }
  #[test]
  fn task_projection_hides_cache_paths_and_other_callers() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (t,_)=workspace::claim(root,"agent_a",&json!({}),json!({"kind":"employee","provider":"muse","result":{"content":"ok","media":[{"local_path":"private"}]}})).unwrap();
    let id = field(&t, "id");
    assert!(owned(root, "agent_b", id).is_err());
    let view = task_view(&owned(root, "agent_a", id).unwrap());
    assert_eq!(view["result"]["text"], "ok");
    assert!(!view.to_string().contains("private"));
    assert!(!view.to_string().contains("agent_a"));
  }
  #[tokio::test]
  async fn head_only_sends_headers() {
    use tokio::io::AsyncReadExt;
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = TcpStream::connect(server.local_addr().unwrap())
      .await
      .unwrap();
    let (mut socket, _) = server.accept().await.unwrap();
    send(&mut socket, "200 OK", JSON, b"hidden", true)
      .await
      .unwrap();
    drop(socket);
    let mut output = String::new();
    client.read_to_string(&mut output).await.unwrap();
    assert!(output.contains("Content-Length: 6"));
    assert!(output.ends_with("\r\n\r\n"));
  }
}
