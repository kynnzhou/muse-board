//! Pure REST-to-tool translation. HTTP handles authentication, upload bytes and HEAD responses.
use crate::workspace_tools;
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

// Response projections always include their keys, even when a value is null. Keep the
// envelope explicit so clients can distinguish a single chat job from a generation batch.
fn object(properties: Value) -> Value {
  let required: Vec<_> = properties.as_object().unwrap().keys().collect();
  json!({"type":"object", "required":required, "properties":properties})
}

fn model(name: &str) -> Value {
  json!({"$ref":format!("#/components/schemas/{name}")})
}

fn list(name: &str) -> Value {
  json!({"type":"array", "items":model(name)})
}

fn models() -> Value {
  let string = json!({"type":"string"});
  let int = json!({"type":"integer"});
  let flag = json!({"type":"boolean"});
  let maybe = json!({"type":["string","null"]});
  let duration = json!({"type":["integer","null"]});
  let timestamp = json!({"type":"integer","description":"Unix time in milliseconds"});
  let choices = json!({"type":["array","null"],"items":string});
  let output = json!({"anyOf":[model("Output"),{"type":"null"}]});
  let mut schemas = json!({});
  schemas["Error"] = object(json!({"error":string}));
  schemas["Employee"] = object(
    json!({"id":string,"handle":string,"name":string,"description":string,
    "avatar":int,"has_account":flag,"status":{"enum":["bound","needs_account"]},
    "version":int,"revision":int,"updated_at":timestamp}),
  );
  schemas["ManagedEmployee"] = json!({"allOf":[model("Employee"),object(json!({
    "account":maybe,"auto_swap":flag,"swap_mode":workspace_tools::field("employee_create","swap_mode")
  }))]});
  schemas["Account"] = object(
    json!({"id":string,"alias":maybe,"status":string,"group":maybe,
    "videoCooldownUntil":duration}),
  );
  schemas["File"] =
    object(json!({"path":string,"bytes":int,"sha256":string,"group":string,"editable":flag}));
  schemas["Snapshot"] = object(json!({"id":string,"created_at":timestamp,"version":int,
    "files":int,"bytes":int,"account":maybe,"reason":string}));
  schemas["Swap"] = object(json!({"id":string,"from_account":maybe,"to_account":maybe,
    "status":string,"ended_at":timestamp,"version":int}));
  schemas["Task"] = object(
    json!({"id":string,"code":string,"status":string,"title":maybe,"prompt":string,
    "employeeId":string,"employee":object(json!({"name":string,"id":string})),"parentId":maybe,
    "createdAt":timestamp,"choices":choices,"turns":{"type":["array","null"],"items":object(json!({
      "messageId":maybe,"text":maybe,"followup":string}))},
    "result":object(json!({"text":maybe,"files":{"type":"array","items":object(json!({
      "asset_id":string,"download_url":string}))}}))}),
  );
  schemas["Output"] = object(
    json!({"asset_id":string,"kind":string,"mime":string,"filename":string,
    "available":flag,"bytes":int,"duration_ms":duration,"conversation_id":maybe,
    "download_url":{"type":["string","null"],"description":"Relative content URL. Use the caller's bearer key."}}),
  );
  schemas["Job"] = object(
    json!({"id":string,"site":string,"kind":string,"mode":string,"prompt":string,
    "account":string,"state":string,"status":workspace_tools::field("muse_list_jobs","status"),
    "error":{"anyOf":[{"type":"null"},object(json!({"code":string,"message":string}))]},
    "needs_human":flag,"version":int,"created_at":timestamp,"conversation_id":maybe,"outputs":list("Output"),
    "result":{"anyOf":[{"type":"null"},object(json!({"text":string,"choices":choices,"text_truncated":flag}))]},
    "operation":string,"chain_id":maybe,"batch_id":maybe}),
  );
  schemas["Chain"] = object(
    json!({"id":string,"site":string,"conversation_id":string,"status":string,
    "stop_reason":maybe,"mode":string,"directive":maybe,"plan":{"oneOf":[object(json!({"times":int})),
    object(json!({"target_seconds":int}))]},"max_steps":int,"steps_done":int,"account":string,
    "source_asset_id":string,"latest_output":output,"version":int,"steps":{"type":"array","items":object(json!({
      "step":int,"job_id":string,"status":string,"state":string,"duration_ms":duration,"output":output}))}}),
  );
  schemas
}

fn response_schema(tool: &str, path: &str) -> Value {
  let string = json!({"type":"string"});
  let int = json!({"type":"integer"});
  let flag = json!({"type":"boolean"});
  let maybe = json!({"type":["string","null"]});
  let managed = model("ManagedEmployee");
  let properties = match tool {
    "_response" if path == "/v1/health" => json!({"ok":flag,"service":string}),
    "_response" => {
      json!({"openapi":string,"info":{"type":"object"},"paths":{"type":"object"},"components":{"type":"object"}})
    }
    "muse_status" => {
      json!({"ok":flag,"version":string,"local":flag,"sites":{"type":"array","items":string},
      "key":object(json!({"id":string,"scope":{"enum":["read","generate","staff"]}}))})
    }
    "muse_reference" => {
      json!({"reference_id":string,"filename":string,"mime":string,"bytes":int,"sha256":string,"kind":string})
    }
    "muse_generate" => {
      return json!({"oneOf":[object(json!({"job":model("Job")})),
      object(json!({"jobs":list("Job"),"batch_id":string,"replayed":flag}))]})
    }
    "muse_list_jobs" => json!({"jobs":list("Job"),"next_cursor":maybe}),
    "muse_get_job" | "muse_cancel_job" => json!({"job":model("Job")}),
    "muse_delete_output" => {
      json!({"asset_id":string,"job_id":string,"trashed":flag,"already_trashed":flag})
    }
    "muse_extend_video" => json!({"chain":model("Chain"),"jobs":list("Job"),"replayed":flag}),
    "muse_get_extend" | "muse_cancel_extend" => json!({"chain":model("Chain")}),
    "muse_conversation" => {
      json!({"conversation_id":string,"site":string,"status":string,"can_extend":flag,
      "latest_output":{"anyOf":[model("Output"),{"type":"null"}]},"turns":list("Job")})
    }
    "employee_list" => json!({"employees":list("Employee")}),
    "employee_get" => json!({"employee":model("Employee")}),
    "employee_create" | "employee_update" | "employee_import" | "employee_restore" => {
      json!({"employee":managed})
    }
    "employee_delete" => json!({"deleted":flag,"id":string}),
    "employee_sync" => {
      json!({"employee":managed,"local_only":flag,"changed":flag,"changed_files":int,
      "files":int,"files_read":int,"snapshot_id":maybe})
    }
    "employee_files" => json!({"files":list("File"),"version":int}),
    "employee_file_write" => json!({"file":model("File"),"version":int}),
    "employee_snapshots" => json!({"snapshots":list("Snapshot")}),
    "employee_swaps" => json!({"swaps":list("Swap")}),
    "employee_set_account" | "employee_detach" | "employee_swap_retry" | "employee_swap_undo" => {
      let mut result = object(json!({"employee":managed,"swap":model("Swap")}));
      if tool == "employee_swap_retry" {
        result["properties"]["replayed"] = flag;
      }
      return result;
    }
    "employee_export" => {
      json!({"employee":object(json!({"id":string,"name":string,"handle":string})),
      "files":int,"download_url":{"type":"string","format":"uri"},"download_expires_at":{"type":"string","format":"date-time"},
      "url":{"type":"string","format":"uri"},"requires_authorization":{"const":false}})
    }
    "account_list" => json!({"accounts":list("Account")}),
    "task_list" => json!({"tasks":list("Task")}),
    "task_create" | "task_get" | "task_wait" | "task_reply" | "task_cancel" | "task_rerun" => {
      json!({"task":model("Task")})
    }
    _ => unreachable!("missing REST response schema for {tool}"),
  };
  object(properties)
}

fn binary() -> Value {
  json!({"schema":{"type":"string","format":"binary"}})
}

fn request_body(tool: &str) -> Option<Value> {
  use workspace_tools::rest_body;
  let employee = &["employee"];
  let task = &["task", "code"];
  let mut content = json!({});
  let schema = match tool {
    "muse_generate" => {
      let mut generate = rest_body(tool, &[]);
      generate["properties"]["mode"] = json!({"type":"string","enum":["text","reference"]});
      // The mode is inferred when omitted. If supplied, it must agree with the reference.
      generate["if"] = json!({"anyOf":workspace_tools::reference_sources()});
      generate["then"] = json!({"properties":{"mode":{"const":"reference"}}});
      generate["else"] = json!({"properties":{"mode":{"const":"text"}}});
      let mut chat = rest_body("muse_chat", &[]);
      chat["properties"]["kind"] = json!({"type":"string","const":"chat"});
      chat["required"] = json!(["kind", "prompt"]);
      chat["properties"]["attachments"]["items"]["oneOf"]
        .as_array_mut()
        .unwrap()
        .push(workspace_tools::field(tool, "reference_id"));
      json!({"oneOf":[generate,chat]})
    }
    "muse_extend_video" => rest_body(tool, &["asset_id", "conversation_id"]),
    "muse_reference" => {
      for mime in [
        "application/octet-stream",
        "image/png",
        "image/jpeg",
        "image/webp",
        "video/mp4",
      ] {
        content[mime] = binary();
      }
      let data = workspace_tools::field(tool, "data");
      let name = json!({"type":"string","maxLength":240});
      json!({"type":"object","properties":{"filename":name,"name":name,"mime":{"type":"string"},
        "data":data,"data_base64":data},"oneOf":[{"required":["data"]},{"required":["data_base64"]}]})
    }
    "employee_import" => {
      content["application/zip"] = binary();
      content["application/octet-stream"] = binary();
      rest_body(tool, &[])
    }
    "employee_file_write" => {
      content["application/octet-stream"] = binary();
      for mime in ["text/plain", "text/markdown"] {
        content[mime] = json!({"schema":{"type":"string"}});
      }
      rest_body(tool, &["employee", "path"])
    }
    "task_create" | "employee_create" => rest_body(tool, &[]),
    "task_reply" | "task_rerun" => rest_body(tool, task),
    "employee_update" | "employee_sync" | "employee_set_account" | "employee_export" => {
      rest_body(tool, employee)
    }
    "employee_detach" => rest_body("employee_set_account", &["employee", "account"]),
    "employee_restore" => rest_body(tool, &["employee", "snapshot_id"]),
    "employee_swap_retry" | "employee_swap_undo" => rest_body(tool, &["employee", "swap_id"]),
    "employee_delete" => {
      let mut delete = rest_body(tool, employee);
      delete["required"] = json!([]); // confirm_name may be supplied in the query instead.
      delete
    }
    _ => return None,
  };
  content["application/json"] = json!({"schema":schema});
  let required = matches!(
    tool,
    "muse_generate"
      | "muse_reference"
      | "employee_create"
      | "employee_import"
      | "employee_update"
      | "employee_file_write"
      | "employee_set_account"
      | "task_create"
      | "task_reply"
  );
  Some(json!({"required":required,"content":content}))
}

fn responses(method: &str, path: &str, tool: &str) -> Value {
  let head = method == "HEAD";
  let download = tool == "employee_export" && method == "GET";
  let mut ok =
    json!({"description":"Success","headers":{"Content-Length":{"schema":{"type":"integer"}}}});
  if !head {
    ok["content"] = match tool {
      "employee_export" if download => json!({"application/zip":binary()}),
      "employee_file_read" => {
        json!({"text/plain":{"schema":{"type":"string"}},"application/octet-stream":binary()})
      }
      "muse_asset_content" => json!({"application/octet-stream":binary()}),
      _ => json!({"application/json":{"schema":response_schema(tool,path)}}),
    };
  }
  let mut result = json!({"200":ok});
  let mut error = |status: &str, description: &str| {
    let mut response = json!({"description":description});
    if !head {
      response["content"] = json!({"application/json":{"schema":model("Error")}});
    }
    result[status] = response;
  };
  error("400", "Invalid request or operation rejected, including missing resources, revision conflicts and unavailable files.");
  error(
    "401",
    "Missing, invalid, revoked or rate-limited bearer key.",
  );
  if tool != "_response" {
    error(
      "403",
      if download {
        "Insufficient scope or invalid, expired or revoked download link."
      } else {
        "Insufficient scope."
      },
    );
  }
  if download {
    error("429", "Signed download rate limit exceeded (rate_limited).");
    error("503", "Signed ZIP unavailable (download_unavailable).");
  }
  result
}

fn openapi() -> Value {
  let mut paths = json!({});
  for &(method, template, tool) in ROUTES {
    let mut parameters = Vec::new();
    for segment in template.split('/').filter(|p| p.starts_with('{')) {
      let name = &segment[1..segment.len() - 1];
      let key = match name {
        "ref" => "employee",
        "code" => "task",
        _ => name,
      };
      parameters.push(
        json!({"name":name,"in":"path","required":true,"schema":workspace_tools::field(tool,key)}),
      );
    }
    for &(name, arg, range) in queries(tool) {
      let mut schema = match range {
        Some((min, max)) => json!({"type":"integer", "minimum":min, "maximum":max}),
        None => workspace_tools::field(tool, arg),
      };
      match name {
        "limit" => schema["default"] = json!(20),
        "timeout" => schema["default"] = json!(50),
        "wait" => schema["default"] = json!(0),
        _ => (),
      }
      parameters.push(json!({"name":name, "in":"query", "schema":schema}));
    }
    if tool == "task_create" {
      parameters.push(json!({"name":"Idempotency-Key","in":"header",
        "description":"Alternative to request_id. If both are supplied their values must match.",
        "schema":workspace_tools::field(tool,"request_id")}));
    }
    let mut op = json!({"responses":responses(method, template, tool)});
    if let Some(scope) = workspace_tools::required(tool) {
      op["x-required-scope"] = json!(scope);
    }
    if !matches!(method, "GET" | "HEAD") {
      if let Some(body) = request_body(tool) {
        op["requestBody"] = body;
      }
    }
    match tool {
      "muse_generate" => op["x-mcp-tools"] = json!([tool, "muse_chat"]),
      "employee_detach" => op["x-mcp-tools"] = json!(["employee_set_account"]),
      "_response" | "muse_reference" | "muse_conversation" | "muse_asset_content"
      | "muse_cancel_extend" => (),
      _ => op["x-mcp-tools"] = json!([tool]),
    }
    match tool {
      "employee_export" if method == "GET" => {
        for (name, kind) in [("exp", "integer"), ("kid", "string"), ("sig", "string")] {
          parameters.push(json!({"name":name,"in":"query","schema":{"type":kind}}));
        }
        op["security"] = json!([{"bearer":[]},{"signedExport":[]}]);
        op["description"] = json!("Use a staff key or the complete signed URL with exp, kid, sig and the original snapshot if present.");
      }
      "employee_export" => op["description"] = json!("Issue a ZIP link for the requested snapshot or current profile. Valid for 10 minutes, until key revocation or listener restart."),
      "employee_delete" => op["description"] = json!("Supply the exact current name in confirm_name, in the query or JSON. The query takes precedence."),
      "employee_set_account" => op["description"] = json!("Change the local binding. Use null to detach. This does not migrate remote account files."),
      "employee_sync" => op["description"] = json!("Pull from the linked account. A changed profile creates a backup of the previous revision."),
      "task_wait" => op["description"] = json!("Return the latest task at the deadline without cancelling it. A running status is not a failure."),
      "muse_get_job" => op["description"] = json!("Wait up to wait seconds for a version newer than after_version or a terminal state."),
      "muse_generate" | "task_create" | "muse_extend_video" => op["description"] = json!("Reuse the same request_id in the JSON body for retries with identical input. Waiting does not cancel work."),
      _ => (),
    }
    op["parameters"] = Value::Array(parameters);
    paths[template][method.to_ascii_lowercase()] = op;
  }
  json!({"openapi":"3.1.0", "info":{"title":"Muse Board workspace API", "version":"1.0.0"},
    "security":[{"bearer":[]}],"components":{"schemas":models(),"securitySchemes":{
      "bearer":{"type":"http","scheme":"bearer"},"signedExport":{"type":"apiKey","in":"query","name":"sig"}}},
    "paths":paths})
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
    // A task may already have been dispatched when a client notices a missing file or a
    // stale profile. Reject fields the task handler cannot forward before that happens.
    if matches!(tool, "task_create" | "task_reply")
      && (args.contains_key("attachments") || args.contains_key("revision"))
    {
      return Err("员工任务接口不支持 attachments 或 revision".into());
    }
    if let Some(id) = args.get("request_id") {
      let id = id.as_str().ok_or("request_id 应为字符串")?;
      if id.trim().is_empty() || id.len() > 100 || !id.bytes().all(|b| (32..=126).contains(&b)) {
        return Err("request_id 需要 1 到 100 个可打印 ASCII 字符".into());
      }
    }
    apply_query(tool, query, &mut args)?;
    // REST clients rely on the upstream page size and wait duration. The MCP handler
    // uses different defaults. Preserve explicit values, including a zero-second poll.
    match tool {
      "task_wait" => {
        args.entry("timeout_seconds").or_insert(json!(50));
      }
      "task_list" => {
        args.entry("limit").or_insert(json!(20));
      }
      _ => (),
    }
    if params.contains_key("task") {
      args.remove("code");
    }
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
  fn every_operation_documents_wire_responses_and_permissions() {
    let doc = openapi();
    assert_eq!(doc["security"], json!([{"bearer":[]}]));
    assert_eq!(
      doc["components"]["schemas"]["Error"]["required"],
      json!(["error"])
    );
    let tools = workspace_tools::tools("staff");
    for &(method, template, tool) in ROUTES {
      let op = &doc["paths"][template][method.to_ascii_lowercase()];
      let responses = op["responses"].as_object().unwrap();
      for code in ["200", "400", "401"] {
        assert!(responses.contains_key(code), "{method} {template} {code}");
      }
      if let Some(scope) = workspace_tools::required(tool) {
        assert_eq!(op["x-required-scope"], scope);
        assert!(responses.contains_key("403"));
      }
      for (code, response) in responses {
        assert_eq!(
          response.get("content").is_none(),
          method == "HEAD",
          "{method} {template} {code}"
        );
        if code != "200" && method != "HEAD" {
          assert_eq!(
            response["content"]["application/json"]["schema"],
            model("Error")
          );
        }
      }
      if let Some(names) = op["x-mcp-tools"].as_array() {
        for name in names {
          assert!(
            tools.as_array().unwrap().iter().any(|t| t["name"] == *name),
            "{name}"
          );
        }
      }
      if matches!(method, "GET" | "HEAD") {
        assert!(op.get("requestBody").is_none());
      }
    }
    fn check_refs(node: &Value, doc: &Value) {
      match node {
        Value::Object(fields) => {
          if let Some(path) = node["$ref"].as_str() {
            assert!(
              doc.pointer(path.strip_prefix('#').unwrap()).is_some(),
              "{path}"
            );
          }
          for field in fields.values() {
            check_refs(field, doc);
          }
        }
        Value::Array(items) => {
          for item in items {
            check_refs(item, doc);
          }
        }
        _ => (),
      }
    }
    check_refs(&doc, &doc);
  }

  #[test]
  fn openapi_separates_request_sources_and_binary_content() {
    let doc = openapi();
    let paths = &doc["paths"];
    let create = &paths["/v1/tasks"]["post"];
    let key = &create["parameters"][0];
    assert_eq!(key["in"], "header");
    assert_eq!(key["name"], "Idempotency-Key");
    assert_eq!(
      key["schema"],
      create["requestBody"]["content"]["application/json"]["schema"]["properties"]["request_id"]
    );
    let jobs = &paths["/v1/jobs"]["post"];
    let branches = &jobs["requestBody"]["content"]["application/json"]["schema"]["oneOf"];
    assert_eq!(
      branches[0]["properties"]["mode"]["enum"],
      json!(["text", "reference"])
    );
    assert_eq!(branches[1]["properties"]["kind"]["const"], "chat");
    assert_eq!(
      branches[1]["properties"]["attachments"]["items"]["oneOf"][2]["type"],
      "string"
    );
    assert_eq!(
      jobs["responses"]["200"]["content"]["application/json"]["schema"]["oneOf"][1]["properties"]
        ["jobs"],
      list("Job")
    );
    for path in ["/v1/assets/{id}/extend", "/v1/conversations/{id}/extend"] {
      let body = &paths[path]["post"]["requestBody"];
      let schema = &body["content"]["application/json"]["schema"];
      assert_eq!(body["required"], false);
      assert!(schema.get("oneOf").is_none());
      assert_eq!(
        schema["not"]["required"],
        json!(["times", "target_seconds"])
      );
      assert!(schema["properties"].get("asset_id").is_none());
      assert!(schema["properties"].get("conversation_id").is_none());
    }
    let files = &paths["/v1/employees/{ref}/files/{path}"];
    let put = &files["put"]["requestBody"]["content"];
    assert_eq!(put["application/octet-stream"], binary());
    assert_eq!(put["application/json"]["schema"]["required"], json!([]));
    assert_eq!(
      put["application/json"]["schema"]["oneOf"],
      json!([{"required":["text"]},{"required":["base64"]}])
    );
    assert_eq!(
      files["get"]["responses"]["200"]["content"]["text/plain"]["schema"]["type"],
      "string"
    );
    assert_eq!(
      paths["/v1/employees/import"]["post"]["requestBody"]["content"]["application/zip"],
      binary()
    );
    assert_eq!(
      paths["/v1/references"]["post"]["requestBody"]["content"]["image/png"],
      binary()
    );
    assert_eq!(
      paths["/v1/assets/{id}/content"]["get"]["responses"]["200"]["content"]
        ["application/octet-stream"],
      binary()
    );
    let reply = &paths["/v1/tasks/{code}/messages"]["post"]["requestBody"]["content"]
      ["application/json"]["schema"];
    assert_eq!(reply["required"], json!(["message"]));
    assert!(reply.get("oneOf").is_none());
    assert!(reply["properties"].get("code").is_none());
  }

  #[test]
  fn upstream_rest_defaults_and_resource_selectors_survive_translation() {
    check(
      "GET",
      "/v1/tasks",
      Value::Null,
      "task_list",
      json!({"limit":20}),
    );
    for (query, timeout) in [("", 50), ("?timeout=", 50), ("?timeout=0", 0)] {
      check(
        "GET",
        &format!("/v1/tasks/V-1/wait{query}"),
        Value::Null,
        "task_wait",
        json!({"task":"V-1","timeout_seconds":timeout}),
      );
    }
    check(
      "POST",
      "/v1/tasks/V-1/messages",
      json!({"code":"V-2","message":"继续","request_id":"same"}),
      "task_reply",
      json!({"task":"V-1","message":"继续","request_id":"same"}),
    );
    check(
      "POST",
      "/v1/employees/ed/export-link?snapshot=s%2B1",
      Value::Null,
      "employee_export",
      json!({"employee":"ed","snapshot_id":"s+1"}),
    );
    check(
      "POST",
      "/v1/employees/import?name=A%2BB",
      json!("AP8="),
      "employee_import",
      json!({"data":"AP8=","name":"A+B"}),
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
    assert!(!is_export_link(
      "GET",
      "/v1/employees/editor/files/export?sig=x"
    ));
    let doc = openapi();
    let get = &doc["paths"]["/v1/employees/{ref}/export"]["get"];
    assert!(get["responses"]["200"]["content"]["application/zip"].is_object());
    let post = &doc["paths"]["/v1/employees/{ref}/export-link"]["post"];
    assert_eq!(
      post["responses"]["200"]["content"]["application/json"]["schema"]["properties"]
        ["download_expires_at"]["format"],
      "date-time"
    );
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
    for id in [
      json!(null),
      json!(3),
      json!(" "),
      json!("a\nb"),
      json!("x".repeat(101)),
    ] {
      assert!(route(
        "POST",
        "/v1/tasks",
        json!({"employee":"ed","prompt":"Hi","request_id":id})
      )
      .is_err());
    }
    assert!(route(
      "POST",
      "/v1/tasks",
      json!({"employee":"ed","prompt":"Hi","revision":1})
    )
    .is_err());
    assert!(route(
      "POST",
      "/v1/tasks/T/messages",
      json!({"message":"Hi","attachments":["r"]})
    )
    .is_err());
  }
}
