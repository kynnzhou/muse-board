//! Pure REST-to-tool translation. HTTP handles authentication, upload bytes and HEAD responses.
use serde_json::{json, Map, Value};

// Keep discovery and dispatch on the same table. A literal path can also be an employee
// handle, so match the method before selecting a path (notably GET vs POST on "import").
const ROUTES: &[(&str, &str, &str)] = &[
  ("GET", "/v1/health", "_response"),
  ("HEAD", "/v1/health", "_response"),
  ("GET", "/v1/openapi.json", "_response"),
  ("GET", "/v1/status", "muse_status"),
  ("GET", "/v1/jobs", "muse_list_jobs"),
  ("POST", "/v1/jobs", "muse_generate"),
  ("GET", "/v1/jobs/{id}", "muse_get_job"),
  ("POST", "/v1/jobs/{id}/cancel", "muse_cancel_job"),
  ("POST", "/v1/references", "muse_reference"),
  ("DELETE", "/v1/assets/{id}", "muse_delete_output"),
  ("GET", "/v1/assets/{id}/content", "muse_asset_content"),
  ("HEAD", "/v1/assets/{id}/content", "muse_asset_content"),
  ("POST", "/v1/assets/{id}/extend", "muse_extend_video"),
  ("GET", "/v1/conversations/{id}", "muse_conversation"),
  ("POST", "/v1/conversations/{id}/extend", "muse_extend_video"),
  ("GET", "/v1/extend-chains/{id}", "muse_get_extend"),
  (
    "POST",
    "/v1/extend-chains/{id}/cancel",
    "muse_cancel_extend",
  ),
  ("GET", "/v1/employees", "employee_list"),
  ("POST", "/v1/employees", "employee_create"),
  ("POST", "/v1/employees/import", "employee_import"),
  ("GET", "/v1/employees/{ref}", "employee_get"),
  ("PATCH", "/v1/employees/{ref}", "employee_update"),
  ("DELETE", "/v1/employees/{ref}", "employee_delete"),
  ("POST", "/v1/employees/{ref}/sync", "employee_sync"),
  ("GET", "/v1/employees/{ref}/files", "employee_files"),
  (
    "GET",
    "/v1/employees/{ref}/files/{path}",
    "employee_file_read",
  ),
  (
    "HEAD",
    "/v1/employees/{ref}/files/{path}",
    "employee_file_read",
  ),
  (
    "PUT",
    "/v1/employees/{ref}/files/{path}",
    "employee_file_write",
  ),
  ("GET", "/v1/employees/{ref}/snapshots", "employee_snapshots"),
  (
    "POST",
    "/v1/employees/{ref}/snapshots/{id}/restore",
    "employee_restore",
  ),
  (
    "POST",
    "/v1/employees/{ref}/account",
    "employee_set_account",
  ),
  ("DELETE", "/v1/employees/{ref}/account", "employee_detach"),
  ("GET", "/v1/employees/{ref}/swaps", "employee_swaps"),
  (
    "POST",
    "/v1/employees/{ref}/swaps/{id}/retry",
    "employee_swap_retry",
  ),
  (
    "POST",
    "/v1/employees/{ref}/swaps/{id}/undo",
    "employee_swap_undo",
  ),
  ("GET", "/v1/employees/{ref}/export", "employee_export"),
  ("POST", "/v1/employees/{ref}/export-link", "employee_export"),
  ("GET", "/v1/accounts", "account_list"),
  ("GET", "/v1/tasks", "task_list"),
  ("POST", "/v1/tasks", "task_create"),
  ("GET", "/v1/tasks/{code}", "task_get"),
  ("GET", "/v1/tasks/{code}/wait", "task_wait"),
  ("POST", "/v1/tasks/{code}/messages", "task_reply"),
  ("POST", "/v1/tasks/{code}/cancel", "task_cancel"),
  ("POST", "/v1/tasks/{code}/rerun", "task_rerun"),
];

// Decode after matching. Form-style '+' means space only in the query. Reject malformed
// escapes and invalid UTF-8 instead of replacing bytes in a resource identifier.
fn decode(raw: &str) -> Result<String, String> {
  let mut bytes = Vec::with_capacity(raw.len());
  let mut input = raw.bytes();
  while let Some(byte) = input.next() {
    if byte == b'%' {
      let mut hex = || {
        input
          .next()
          .and_then(|v| (v as char).to_digit(16))
          .ok_or("URL 百分号编码无效")
      };
      bytes.push((hex()? * 16 + hex()?) as u8);
    } else {
      bytes.push(byte);
    }
  }
  let text = String::from_utf8(bytes).map_err(|_| "URL 不是有效 UTF-8")?;
  if text.contains(char::is_control) {
    return Err("URL 含控制字符".into());
  }
  Ok(text)
}

fn capture(template: &str, path: &str) -> Result<Option<Map<String, Value>>, String> {
  let mut args = Map::new();
  let max_parts = if template.ends_with("/{path}") {
    template.split('/').count()
  } else {
    usize::MAX
  };
  let mut parts = path.splitn(max_parts, '/');
  let mut parent = "";
  for segment in template.split('/') {
    let Some(raw) = parts.next() else {
      return Ok(None);
    };
    let key = match segment {
      "{ref}" => "employee",
      "{code}" => "task",
      "{id}" => match parent {
        "jobs" => "job_id",
        "assets" => "asset_id",
        "conversations" => "conversation_id",
        "extend-chains" => "chain_id",
        "snapshots" => "snapshot_id",
        "swaps" => "swap_id",
        _ => return Err("未知的资源类型".into()),
      },
      "{path}" => {
        // File paths may contain nested directories, including escaped separators.
        let file = decode(raw)?;
        if file.contains(['\\', ':']) || file.split('/').any(|p| matches!(p, "" | "." | "..")) {
          return Err("档案文件路径无效".into());
        }
        args.insert("path".into(), Value::String(file));
        return Ok(Some(args));
      }
      literal if literal == raw => {
        parent = literal;
        continue;
      }
      _ => return Ok(None),
    };
    let id = decode(raw)?;
    if id.trim().is_empty() || id.contains(['/', '\\']) || matches!(id.as_str(), "." | "..") {
      return Err("资源标识无效".into());
    }
    args.insert(key.into(), Value::String(id));
  }
  Ok(parts.next().is_none().then_some(args))
}

// Public query name, tool argument, optional inclusive integer range.
type Query = (&'static str, &'static str, Option<(u64, u64)>);
fn queries(tool: &str) -> &'static [Query] {
  const LIMIT: Query = ("limit", "limit", Some((1, 100)));
  const WAIT: Query = ("wait", "wait_seconds", Some((0, 50)));
  const STATUS: Query = ("status", "status", None);
  match tool {
    "muse_list_jobs" => &[STATUS, LIMIT, ("cursor", "cursor", None)],
    "muse_get_job" => &[
      WAIT,
      (
        "after_version",
        "after_version",
        Some((0, 999_999_999_999_999)),
      ),
    ],
    "muse_get_extend" => &[WAIT],
    "employee_import" => &[("name", "name", None)],
    "employee_delete" => &[("confirm_name", "confirm_name", None)],
    "employee_export" => &[("snapshot", "snapshot_id", None)],
    "task_list" => &[
      ("employee", "employee", None),
      STATUS,
      ("before", "before", None),
      LIMIT,
    ],
    "task_wait" => &[("timeout", "timeout_seconds", Some((0, 120)))],
    _ => &[],
  }
}

fn apply_query(tool: &str, query: &str, args: &mut Map<String, Value>) -> Result<(), String> {
  // Authentication parameters (e.g. signed downloads) belong exclusively to HTTP.
  // Match URLSearchParams.get: only the first occurrence of a named query field is used.
  let mut seen = Vec::new();
  for pair in query.split('&').filter(|s| !s.is_empty()) {
    let (key, raw) = pair.split_once('=').unwrap_or((pair, ""));
    let key = decode(&key.replace('+', " "))?;
    let Some(&(name, arg, range)) = queries(tool).iter().find(|q| q.0 == key) else {
      continue;
    };
    if seen.contains(&name) {
      continue;
    }
    seen.push(name);
    let text = decode(&raw.replace('+', " "))?;
    if name == "after_version" && text.len() > 15 {
      return Err("after_version 最多 15 位".into());
    }
    let value = if let Some((min, max)) = range {
      if text.is_empty() && name != "after_version" {
        continue;
      }
      let n = text
        .parse::<u64>()
        .ok()
        .filter(|n| (min..=max).contains(n) && text.bytes().all(|c| c.is_ascii_digit()))
        .ok_or_else(|| format!("{name} 需要 {min} 到 {max} 之间的整数"))?;
      Value::from(n)
    } else {
      Value::String(text)
    };
    args.insert(arg.into(), value);
  }
  Ok(())
}

pub fn is_export_link(method: &str, target: &str) -> bool {
  let Some((path, query)) = target.split_once('?') else {
    return false;
  };
  method == "GET"
    && matches!(capture("/v1/employees/{ref}/export", path), Ok(Some(_)))
    && url::form_urlencoded::parse(query.as_bytes())
      .any(|(key, _)| matches!(key.as_ref(), "sig" | "kid" | "exp"))
}

fn openapi() -> Value {
  let mut paths = json!({});
  for &(method, template, tool) in ROUTES {
    let mut parameters = Vec::new();
    for segment in template.split('/').filter(|p| p.starts_with('{')) {
      parameters.push(
        json!({"name":&segment[1..segment.len()-1], "in":"path", "required":true,
        "schema":{"type":"string"}}),
      );
    }
    for &(name, _, range) in queries(tool) {
      let schema = match range {
        Some((min, max)) => json!({"type":"integer", "minimum":min, "maximum":max}),
        None => json!({"type":"string"}),
      };
      parameters.push(json!({"name":name, "in":"query", "schema":schema}));
    }
    let mut op = json!({"parameters":parameters, "responses":{"2XX":{"description":"Success"}}});
    if tool != "_response" {
      op["x-mcp-tools"] = if tool == "muse_generate" {
        json!([tool, "muse_chat"])
      } else {
        json!([tool])
      };
    }
    if tool == "employee_export" {
      if method == "GET" {
        for (name, kind) in [("exp", "integer"), ("kid", "string"), ("sig", "string")] {
          parameters.push(json!({"name":name,"in":"query","schema":{"type":kind}}));
        }
        op["parameters"] = json!(parameters);
        op["description"] = json!("Download with a staff key or the exact URL issued by export-link.");
        op["responses"] = json!({"200":{"description":"Employee ZIP","content":{"application/zip":{}}},
          "401":{"description":"Missing or invalid key"},"403":{"description":"Invalid, expired or revoked link, or insufficient scope"},
          "429":{"description":"Issuer rate limit exceeded"},"503":{"description":"Download unavailable"}});
      } else {
        op["description"] = json!("Staff only. The link downloads this ZIP for 10 minutes or until key revocation or listener restart.");
        op["responses"] = json!({"200":{"description":"Temporary download link","content":{"application/json":{"schema":{
          "type":"object","required":["employee","files","download_url","download_expires_at"],"properties":{
            "employee":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"},"handle":{"type":"string"}}},
            "files":{"type":"integer"},"download_url":{"type":"string","format":"uri"},
            "download_expires_at":{"type":"string","format":"date-time"}}}}}},
          "401":{"description":"Missing or invalid key"},"403":{"description":"Staff permission required"}});
      }
    }
    paths[template][method.to_ascii_lowercase()] = op;
  }
  json!({"openapi":"3.1.0", "info":{"title":"Muse Board workspace API", "version":"1.0.0"}, "paths":paths})
}

// REST represents chat attachments by ID and carries a kind discriminator. The MCP chat
// tool uses reference objects and has no kind. Generation infers mode from its references.
fn job_tool(args: &mut Map<String, Value>) -> Result<&'static str, String> {
  if args.get("kind").and_then(Value::as_str) == Some("chat") {
    args.remove("kind");
    if let Some(files) = args.get_mut("attachments") {
      for item in files.as_array_mut().ok_or("attachments 应为数组")? {
        if item.is_string() {
          *item = json!({"reference_id":item});
        }
      }
    }
    return Ok("muse_chat");
  }
  if let Some(mode) = args.remove("mode") {
    let reference = [
      "reference_id",
      "reference_asset_id",
      "reference_image_base64",
    ]
    .iter()
    .any(|key| args.contains_key(*key))
      || args
        .get("reference_ids")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    if mode != (if reference { "reference" } else { "text" }) {
      return Err("生成模式和参考素材不匹配".into());
    }
  }
  Ok("muse_generate")
}

pub fn route(method: &str, target: &str, body: Value) -> Result<(String, Value), String> {
  if target.contains('#') || target.contains(char::is_control) {
    return Err("请求路径无效".into());
  }
  let (path, query) = target.split_once('?').unwrap_or((target, ""));
  for &(verb, template, tool) in ROUTES {
    if verb != method {
      continue;
    }
    let Some(params) = capture(template, path)? else {
      continue;
    };
    if tool == "_response" {
      let response = if path == "/v1/health" {
        json!({"ok":true,"service":"muse-board"})
      } else {
        openapi()
      };
      return Ok((tool.into(), response));
    }
    let mut args = match body {
      Value::Null => Map::new(),
      _ if matches!(method, "GET" | "HEAD") => Map::new(),
      Value::Object(map) => map,
      Value::String(text) if tool == "employee_file_write" => {
        Map::from_iter([("text".into(), Value::String(text))])
      }
      Value::String(data) if matches!(tool, "employee_import" | "muse_reference") => {
        Map::from_iter([("data".into(), Value::String(data))])
      }
      _ => return Err("请求体应为 JSON 对象".into()),
    };
    let tool = if tool == "muse_generate" {
      job_tool(&mut args)?
    } else {
      tool
    };
    if tool == "muse_extend_video"
      && ((params.contains_key("asset_id") && args.contains_key("conversation_id"))
        || (params.contains_key("conversation_id") && args.contains_key("asset_id")))
    {
      return Err("单次续接只能指定一个素材或会话".into());
    }
    apply_query(tool, query, &mut args)?;
    // Neither an untrusted body nor a query can redirect an operation to a different resource.
    args.extend(params);
    return Ok((tool.into(), Value::Object(args)));
  }
  Err("不支持的 REST 方法或路径".into())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn check(method: &str, target: &str, body: Value, tool: &str, args: Value) {
    assert_eq!(
      route(method, target, body).unwrap(),
      (tool.to_owned(), args),
      "{method} {target}"
    );
  }

  #[test]
  fn discovery_matches_dispatch_and_head_has_the_same_response() {
    for method in ["GET", "HEAD"] {
      check(
        method,
        "/v1/health",
        Value::Null,
        "_response",
        json!({"ok":true,"service":"muse-board"}),
      );
    }
    let (key, doc) = route("GET", "/v1/openapi.json", Value::Null).unwrap();
    assert_eq!(key, "_response");
    assert_eq!(doc["openapi"], "3.1.0");
    let paths = doc["paths"].as_object().unwrap();
    assert_eq!(paths.len(), 35);
    assert_eq!(
      paths
        .values()
        .map(|v| v.as_object().unwrap().len())
        .sum::<usize>(),
      45
    );
    for &(method, template, tool) in ROUTES {
      let path = template
        .replace("{id}", "item")
        .replace("{ref}", "editor")
        .replace("{path}", "memory/topics/voice.md")
        .replace("{code}", "V-001");
      assert_eq!(
        route(method, &path, json!({})).unwrap().0,
        tool,
        "{method} {path}"
      );
      let op = &paths[template][method.to_ascii_lowercase()];
      assert!(op["responses"].is_object());
      for p in op["parameters"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["in"] == "path")
      {
        assert_eq!(p["required"], true);
        assert!(template.contains(&format!("{{{}}}", p["name"].as_str().unwrap())));
      }
    }
    assert_eq!(
      paths["/v1/jobs"]["post"]["x-mcp-tools"],
      json!(["muse_generate", "muse_chat"])
    );
  }

  #[test]
  fn only_downloads_with_link_parameters_use_ticket_authorization() {
    let path = "/v1/employees/editor/export";
    for query in ["sig=bad", "exp=0", "snapshot=s&kid=k", "%73ig=x"] {
      assert!(is_export_link("GET", &format!("{path}?{query}")));
    }
    assert!(!is_export_link("GET", &format!("{path}?snapshot=s")));
    assert!(!is_export_link("POST", &format!("{path}-link?sig=x")));
    assert!(!is_export_link("GET", "/v1/employees/editor/files/export?sig=x"));
    let doc = openapi();
    let get = &doc["paths"]["/v1/employees/{ref}/export"]["get"];
    assert!(get["responses"]["200"]["content"]["application/zip"].is_object());
    let post = &doc["paths"]["/v1/employees/{ref}/export-link"]["post"];
    assert_eq!(post["responses"]["200"]["content"]["application/json"]["schema"]["properties"]["download_expires_at"]["format"], "date-time");
  }

  #[test]
  fn media_ids_and_query_types() {
    check(
      "GET",
      "/v1/jobs?limit=2&limit=7",
      Value::Null,
      "muse_list_jobs",
      json!({"limit":2}),
    );
    for (method, path, tool, args) in [
      ("GET", "/v1/status", "muse_status", json!({})),
      (
        "GET",
        "/v1/jobs?status=running&limit=7&cursor=a%2Bb%3D",
        "muse_list_jobs",
        json!({"status":"running","limit":7,"cursor":"a+b="}),
      ),
      (
        "GET",
        "/v1/jobs/j?wait=0&after_version=12",
        "muse_get_job",
        json!({"job_id":"j","wait_seconds":0,"after_version":12}),
      ),
      (
        "POST",
        "/v1/jobs/j/cancel",
        "muse_cancel_job",
        json!({"job_id":"j"}),
      ),
      (
        "DELETE",
        "/v1/assets/a",
        "muse_delete_output",
        json!({"asset_id":"a"}),
      ),
      (
        "GET",
        "/v1/assets/a/content?exp=1&kid=2&sig=test",
        "muse_asset_content",
        json!({"asset_id":"a"}),
      ),
      (
        "HEAD",
        "/v1/assets/a/content",
        "muse_asset_content",
        json!({"asset_id":"a"}),
      ),
      (
        "GET",
        "/v1/conversations/c",
        "muse_conversation",
        json!({"conversation_id":"c"}),
      ),
      (
        "GET",
        "/v1/extend-chains/k?wait=50",
        "muse_get_extend",
        json!({"chain_id":"k","wait_seconds":50}),
      ),
      (
        "POST",
        "/v1/extend-chains/k/cancel",
        "muse_cancel_extend",
        json!({"chain_id":"k"}),
      ),
    ] {
      check(method, path, Value::Null, tool, args);
    }
    check(
      "POST",
      "/v1/assets/a/extend",
      json!({"times":2}),
      "muse_extend_video",
      json!({"asset_id":"a","times":2}),
    );
    check(
      "POST",
      "/v1/conversations/c/extend",
      json!({"directive":"继续"}),
      "muse_extend_video",
      json!({"conversation_id":"c","directive":"继续"}),
    );
    let upload = json!({"filename":"test.txt","data":"eA=="});
    check(
      "POST",
      "/v1/references",
      upload.clone(),
      "muse_reference",
      upload,
    );
  }

  #[test]
  fn jobs_adapt_rest_only_fields_and_preserve_request_id() {
    check(
      "POST",
      "/v1/jobs",
      json!({"kind":"chat","prompt":"问题","attachments":["r",{"reference_id":"s"}],"request_id":"one"}),
      "muse_chat",
      json!({"prompt":"问题","attachments":[{"reference_id":"r"},{"reference_id":"s"}],"request_id":"one"}),
    );
    check(
      "POST",
      "/v1/jobs",
      json!({"kind":"video","mode":"reference","reference_ids":["r"],"prompt":"风景"}),
      "muse_generate",
      json!({"kind":"video","reference_ids":["r"],"prompt":"风景"}),
    );
    check(
      "POST",
      "/v1/jobs",
      json!({"kind":"image","mode":"text","prompt":"图"}),
      "muse_generate",
      json!({"kind":"image","prompt":"图"}),
    );
    assert!(route(
      "POST",
      "/v1/jobs",
      json!({"kind":"image","mode":"reference"})
    )
    .is_err());
    assert!(route(
      "POST",
      "/v1/assets/a/extend",
      json!({"conversation_id":"c"})
    )
    .is_err());
  }

  #[test]
  fn employee_resource_and_subresource_arguments() {
    for (method, path, tool, expected) in [
      ("GET", "/v1/accounts", "account_list", json!({})),
      ("GET", "/v1/employees", "employee_list", json!({})),
      (
        "GET",
        "/v1/employees/import",
        "employee_get",
        json!({"employee":"import"}),
      ),
      (
        "GET",
        "/v1/employees/%E7%BC%96%E8%BE%91+A",
        "employee_get",
        json!({"employee":"编辑+A"}),
      ),
      (
        "DELETE",
        "/v1/employees/e?confirm_name=A+B",
        "employee_delete",
        json!({"employee":"e","confirm_name":"A B"}),
      ),
      (
        "POST",
        "/v1/employees/e/sync",
        "employee_sync",
        json!({"employee":"e"}),
      ),
      (
        "GET",
        "/v1/employees/e/files",
        "employee_files",
        json!({"employee":"e"}),
      ),
      (
        "GET",
        "/v1/employees/e/files/memory/topics/one%20two.md",
        "employee_file_read",
        json!({"employee":"e","path":"memory/topics/one two.md"}),
      ),
      (
        "HEAD",
        "/v1/employees/e/files/memory%2Fone.md",
        "employee_file_read",
        json!({"employee":"e","path":"memory/one.md"}),
      ),
      (
        "GET",
        "/v1/employees/e/snapshots",
        "employee_snapshots",
        json!({"employee":"e"}),
      ),
      (
        "POST",
        "/v1/employees/e/snapshots/s/restore",
        "employee_restore",
        json!({"employee":"e","snapshot_id":"s"}),
      ),
      (
        "DELETE",
        "/v1/employees/e/account",
        "employee_detach",
        json!({"employee":"e"}),
      ),
      (
        "GET",
        "/v1/employees/e/swaps",
        "employee_swaps",
        json!({"employee":"e"}),
      ),
      (
        "POST",
        "/v1/employees/e/swaps/s/retry",
        "employee_swap_retry",
        json!({"employee":"e","swap_id":"s"}),
      ),
      (
        "POST",
        "/v1/employees/e/swaps/s/undo",
        "employee_swap_undo",
        json!({"employee":"e","swap_id":"s"}),
      ),
      (
        "GET",
        "/v1/employees/e/export?snapshot=s&sig=test",
        "employee_export",
        json!({"employee":"e","snapshot_id":"s"}),
      ),
      (
        "POST",
        "/v1/employees/e/export-link?snapshot=s",
        "employee_export",
        json!({"employee":"e","snapshot_id":"s"}),
      ),
    ] {
      check(method, path, Value::Null, tool, expected);
    }
    check(
      "POST",
      "/v1/employees",
      json!({"name":"编辑"}),
      "employee_create",
      json!({"name":"编辑"}),
    );
    check(
      "POST",
      "/v1/employees/import?name=A%26B",
      json!({"data":"eA=="}),
      "employee_import",
      json!({"data":"eA==","name":"A&B"}),
    );
    check(
      "PATCH",
      "/v1/employees/e",
      json!({"employee":"other","auto_swap":false}),
      "employee_update",
      json!({"employee":"e","auto_swap":false}),
    );
    check(
      "DELETE",
      "/v1/employees/e",
      json!({"confirm_name":"A"}),
      "employee_delete",
      json!({"employee":"e","confirm_name":"A"}),
    );
    check(
      "POST",
      "/v1/employees/e/account",
      json!({"account":"a","mode":"merge"}),
      "employee_set_account",
      json!({"employee":"e","account":"a","mode":"merge"}),
    );
    check(
      "PUT",
      "/v1/employees/e/files/SOUL.md",
      json!("样例"),
      "employee_file_write",
      json!({"employee":"e","path":"SOUL.md","text":"样例"}),
    );
    check(
      "PUT",
      "/v1/employees/e/files/USER.md?path=ignored",
      json!({"path":"other","base64":"eA=="}),
      "employee_file_write",
      json!({"employee":"e","path":"USER.md","base64":"eA=="}),
    );
  }

  #[test]
  fn tasks_use_task_codes_and_distinct_timeout_name() {
    check(
      "GET",
      "/v1/tasks?employee=ed&status=done&before=V-2&limit=1",
      Value::Null,
      "task_list",
      json!({"employee":"ed","status":"done","before":"V-2","limit":1}),
    );
    let body = json!({"employee":"ed","prompt":"任务","request_id":"test"});
    check("POST", "/v1/tasks", body.clone(), "task_create", body);
    check(
      "GET",
      "/v1/tasks/V-1",
      Value::Null,
      "task_get",
      json!({"task":"V-1"}),
    );
    check(
      "GET",
      "/v1/tasks/V-1/wait?timeout=120",
      Value::Null,
      "task_wait",
      json!({"task":"V-1","timeout_seconds":120}),
    );
    check(
      "POST",
      "/v1/tasks/V-1/messages",
      json!({"task":"other","message":"继续"}),
      "task_reply",
      json!({"task":"V-1","message":"继续"}),
    );
    check(
      "POST",
      "/v1/tasks/V-1/cancel",
      Value::Null,
      "task_cancel",
      json!({"task":"V-1"}),
    );
    check(
      "POST",
      "/v1/tasks/V-1/rerun",
      Value::Null,
      "task_rerun",
      json!({"task":"V-1"}),
    );
  }

  #[test]
  fn rejects_ambiguous_or_malformed_targets() {
    for path in [
      "/health",
      "/v1/jobs/",
      "/v1/jobs//cancel",
      "/v1/jobs/a/b",
      "/v1/tasks/%2F",
      "/v1/tasks/%",
      "/v1/tasks/%GG",
      "/v1/tasks/%ff",
      "/v1/tasks/%00",
      "/v1/employees/e/files/",
      "/v1/employees/e/files/../USER.md",
      "/v1/employees/e/files/memory%2F%2E%2E%2FUSER.md",
      "/v1/employees/e/files/memory%5Ctopic.md",
      "/v1/employees/e/files/memory//topic.md",
      "/v1/tasks/x/wait?timeout=121",
      "/v1/tasks?limit=0",
      "/v1/jobs?limit=101",
      "/v1/jobs/j?wait=-1",
      "/v1/extend-chains/k?wait=51",
      "/v1/jobs/j?after_version=1.1",
      "/v1/jobs/j?after_version=0000000000000001",
      "/v1/status#fragment",
    ] {
      assert!(route("GET", path, Value::Null).is_err(), "{path}");
    }
    for (method, path) in [
      ("HEAD", "/v1/jobs"),
      ("POST", "/v1/health"),
      ("PUT", "/v1/employees/e"),
      ("DELETE", "/v1/tasks/t"),
      ("GET", "/v1/tasks/t/messages"),
      ("OPTIONS", "/v1/status"),
    ] {
      assert!(route(method, path, Value::Null).is_err(), "{method} {path}");
    }
    assert!(route("POST", "/v1/jobs", json!([])).is_err());
  }
}
