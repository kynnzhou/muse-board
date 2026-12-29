//! MCP discovery and REST dispatch share the same minimum permissions. Caller ownership
//! checks belong in the handlers, after the bridge has authorized the operation.
use crate::agent_access::allows;
use serde_json::{json, Map, Value};

// Name, minimum scope, description, required fields and optional fields. Preserve CLI order.
type Tool = (
  &'static str,
  &'static str,
  &'static str,
  &'static [&'static str],
  &'static [&'static str],
);
const TOOLS: &[Tool] = &[
  (
    "muse_status",
    "read",
    "查看 Muse Board 服务状态和当前调用方的可用能力。",
    &[],
    &[],
  ),
  (
    "muse_generate",
    "generate",
    "按提示词生成图片或视频。重试同一请求时复用 request_id，参考素材只选一种来源。",
    &["kind", "prompt"],
    &[
      "account",
      "site",
      "reference_id",
      "reference_ids",
      "reference_asset_id",
      "reference_image_base64",
      "repeat",
      "request_id",
      "wait_seconds",
    ],
  ),
  (
    "muse_chat",
    "generate",
    "向 Muse 发送消息，可附带参考文件或使用 conversation_id 继续会话。",
    &["prompt"],
    &[
      "conversation_id",
      "account",
      "attachments",
      "request_id",
      "wait_seconds",
    ],
  ),
  (
    "muse_get_job",
    "read",
    "查询当前调用方的作业状态和产物，可限时等待更新。",
    &["job_id"],
    &["wait_seconds", "after_version"],
  ),
  (
    "muse_list_jobs",
    "read",
    "按状态和游标分页查询当前调用方的作业。",
    &[],
    &["status", "limit", "cursor"],
  ),
  (
    "muse_cancel_job",
    "generate",
    "取消当前调用方尚未完成的作业。远端可能仍会消耗额度。",
    &["job_id"],
    &[],
  ),
  (
    "muse_extend_video",
    "generate",
    "从一份视频素材或一个会话续接视频。次数和目标时长最多指定一项。",
    &[],
    &[
      "asset_id",
      "conversation_id",
      "mode",
      "directive",
      "times",
      "target_seconds",
      "request_id",
      "wait_seconds",
    ],
  ),
  (
    "muse_get_extend",
    "read",
    "查询当前调用方的视频续接进度和结果。",
    &["chain_id"],
    &["wait_seconds"],
  ),
  (
    "muse_delete_output",
    "generate",
    "删除当前调用方指定的单个产物，保留作业记录。",
    &["asset_id"],
    &[],
  ),
  (
    "employee_list",
    "read",
    "列出员工基本信息和绑定状态，不返回档案文件。",
    &[],
    &[],
  ),
  (
    "employee_get",
    "read",
    "按员工标识、ID 或姓名查询基本信息和版本。",
    &["employee"],
    &[],
  ),
  (
    "employee_create",
    "staff",
    "创建本机员工，可指定员工标识和绑定账号。",
    &["name"],
    &[
      "handle",
      "description",
      "avatar",
      "auto_swap",
      "swap_mode",
      "account",
    ],
  ),
  (
    "employee_update",
    "staff",
    "修改员工资料或自动换绑偏好，账号变更请使用 employee_set_account。",
    &["employee"],
    &[
      "name",
      "handle",
      "description",
      "avatar",
      "auto_swap",
      "swap_mode",
      "revision",
    ],
  ),
  (
    "employee_delete",
    "staff",
    "删除员工和本机快照，confirm_name 必须与员工当前姓名完全一致。",
    &["employee", "confirm_name"],
    &["revision"],
  ),
  (
    "employee_sync",
    "staff",
    "读取绑定账号的 Muse 档案，有变化时备份原版本。存在本机编辑时请先预览。",
    &["employee"],
    &["revision"],
  ),
  (
    "employee_files",
    "staff",
    "列出员工档案的文件路径、大小、摘要和可编辑状态。",
    &["employee"],
    &[],
  ),
  (
    "employee_file_read",
    "staff",
    "读取员工档案中指定相对路径的文件内容。",
    &["employee", "path"],
    &[],
  ),
  (
    "employee_file_write",
    "staff",
    "写入本机员工档案，只接受 text 或 base64 其中一项，自定义技能支持二进制资源。",
    &["employee", "path"],
    &["text", "base64", "revision"],
  ),
  (
    "employee_snapshots",
    "staff",
    "列出本机员工快照及其版本和时间。",
    &["employee"],
    &[],
  ),
  (
    "employee_restore",
    "staff",
    "按快照 ID 恢复员工资料、文件和本机绑定。",
    &["employee", "snapshot_id"],
    &["revision"],
  ),
  (
    "employee_set_account",
    "staff",
    "绑定或更换本机 Muse 账号，传 null 解绑。不会主动覆盖远端档案。",
    &["employee", "account"],
    &["mode", "revision"],
  ),
  (
    "employee_swaps",
    "staff",
    "查看员工的本机绑定变更及换绑编号。",
    &["employee"],
    &[],
  ),
  (
    "employee_swap_retry",
    "staff",
    "按换绑编号重试指定的员工换绑。",
    &["employee", "swap_id"],
    &["mode", "revision"],
  ),
  (
    "employee_swap_undo",
    "staff",
    "撤销员工最近一次换绑，须指定换绑编号。",
    &["employee", "swap_id"],
    &["revision"],
  ),
  (
    "account_list",
    "staff",
    "查看可用于员工绑定的 Muse 账号。",
    &[],
    &[],
  ),
  (
    "employee_export",
    "staff",
    "导出员工当前档案或指定快照，返回 10 分钟内可直接下载的 ZIP 链接。签发密钥撤销后链接失效。",
    &["employee"],
    &["snapshot_id"],
  ),
  (
    "task_create",
    "generate",
    "向员工派发任务，重试时使用原 request_id 避免重复派发。",
    &["employee", "prompt"],
    &["title", "request_id", "wait_seconds", "autonomous"],
  ),
  (
    "task_reply",
    "generate",
    "向已有任务追加消息或回复所选选项的正文。",
    &["message"],
    &["task", "code", "wait_seconds", "request_id"],
  ),
  (
    "task_cancel",
    "generate",
    "取消当前调用方指定的任务。",
    &[],
    &["task", "code"],
  ),
  (
    "task_rerun",
    "generate",
    "重新派发指定任务，可能再次消耗账号额度。",
    &[],
    &["task", "code", "request_id"],
  ),
  (
    "task_get",
    "read",
    "按任务编号查看状态、回复和可选项。",
    &[],
    &["task", "code"],
  ),
  (
    "task_wait",
    "read",
    "限时等待任务更新，等待超时不会取消任务。",
    &[],
    &["task", "code", "timeout_seconds"],
  ),
  (
    "task_list",
    "read",
    "按员工或状态分页列出当前调用方的任务。",
    &[],
    &["employee", "status", "before", "limit"],
  ),
  (
    "employee_import",
    "staff",
    "从 Base64 编码的 ZIP 新建未绑定员工，可另指定姓名。",
    &["data"],
    &["name"],
  ),
];

pub fn required(action: &str) -> Option<&'static str> {
  // REST-only actions must not appear in MCP tools/list.
  match action {
    "muse_conversation" | "muse_asset_content" => Some("read"),
    "muse_reference" | "muse_cancel_extend" => Some("generate"),
    "employee_detach" => Some("staff"),
    _ => TOOLS.iter().find(|t| t.0 == action).map(|t| t.1),
  }
}

pub(crate) fn field(action: &str, key: &str) -> Value {
  match key {
    "kind" => json!({"type":"string", "enum":["image","video"]}),
    "site" => json!({"type":"string", "enum":["muse"]}),
    "prompt" | "message" => {
      let max = match action {
        "muse_generate" => 4000,
        _ => 32000,
      };
      json!({"type":"string", "minLength":1, "maxLength":max})
    }
    "title" => json!({"type":"string", "maxLength":120}),
    "request_id" => {
      json!({"type":"string", "minLength":1, "maxLength":100, "pattern":"^[ -~]*[!-~][ -~]*$", "description":"同一请求的重试使用相同的唯一编号。"})
    }
    "reference_ids" => {
      json!({"type":"array", "minItems":1, "maxItems":6, "items":field(action,"reference_id")})
    }
    "attachments" => json!({"type":"array", "maxItems":6, "items":{"oneOf":[
      {"type":"object", "properties":{"reference_id":field(action,"reference_id")},
       "required":["reference_id"], "additionalProperties":false},
      {"type":"object", "properties":{"filename":{"type":"string","minLength":1,"maxLength":240}, "mime":{"type":"string","maxLength":100},
        "data_base64":{"type":"string","minLength":1,"contentEncoding":"base64"}},
       "required":["filename","data_base64"], "additionalProperties":false}
    ]}}),
    "repeat" => json!({"type":"integer", "minimum":1, "maximum":4}),
    "status" if action == "muse_list_jobs" => {
      json!({"type":"string", "enum":["queued","running","succeeded","failed","needs_review","cancelled"]})
    }
    "status" if action == "task_list" => {
      json!({"type":"string", "enum":["queued","submitted","running","waiting_account","waiting_approval","needs_review","done","failed","cancelled"]})
    }
    "limit" => json!({"type":"integer", "minimum":1, "maximum":100}),
    "after_version" => json!({"type":"integer", "minimum":0, "maximum":999_999_999_999_999u64}),
    "timeout_seconds" => json!({"type":"integer", "minimum":1, "maximum":120}),
    "wait_seconds" => {
      let max = if action.starts_with("task_") { 120 } else { 50 };
      json!({"type":"integer", "minimum":0, "maximum":max})
    }
    "mode" if action == "muse_extend_video" => {
      json!({"type":"string", "enum":["auto","directive"]})
    }
    "directive" => json!({"type":"string", "minLength":1, "maxLength":1000}),
    "times" => json!({"type":"integer", "minimum":1, "maximum":6}),
    "target_seconds" => json!({"type":"integer", "minimum":15, "maximum":60, "multipleOf":5}),
    "employee" => {
      json!({"type":"string", "minLength":1, "maxLength":200, "description":"员工标识、ID 或姓名。"})
    }
    "name" | "confirm_name" => json!({"type":"string", "minLength":1, "maxLength":60}),
    "handle" => {
      json!({"type":"string", "minLength":2, "maxLength":40, "pattern":"^[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]$"})
    }
    "description" => json!({"type":"string", "maxLength":280}),
    "revision" => {
      json!({"type":"integer", "minimum":1, "description":"预期的员工档案版本，版本不一致时停止。"})
    }
    "avatar" => json!({"type":"integer", "minimum":0, "maximum":u32::MAX}),
    "auto_swap" | "autonomous" => json!({"type":"boolean"}),
    "account" if action == "employee_set_account" => {
      json!({"type":["string","null"], "minLength":1, "maxLength":200, "description":"Muse 账号别名或 ID，传 null 解绑。"})
    }
    "mode" => json!({"type":"string", "enum":["merge","clean"]}),
    "swap_mode" => {
      json!({"type":"string", "enum":["merge","clean"], "description":"员工的默认换绑模式。"})
    }
    "account" if action.starts_with("employee_") => {
      json!({"type":"string", "minLength":1, "maxLength":200})
    }
    "before" | "cursor" => json!({"type":"string", "minLength":1, "maxLength":40}),
    "account" | "snapshot_id" | "swap_id" | "job_id" | "chain_id" | "asset_id"
    | "conversation_id" | "reference_id" | "reference_asset_id" => {
      json!({"type":"string", "minLength":1, "maxLength":100})
    }
    "path" => {
      json!({"type":"string", "minLength":1, "maxLength":512, "description":"employee_files 返回的相对路径，例如 IDENTITY.md。"})
    }
    "text" => json!({"type":"string"}),
    "base64" => json!({"type":"string", "contentEncoding":"base64"}),
    "reference_image_base64" => {
      json!({"type":"string", "minLength":1, "maxLength":11_184_812, "contentEncoding":"base64"})
    }
    "data" => {
      json!({"type":"string", "minLength":1, "contentEncoding":"base64"})
    }
    "task" | "code" => {
      json!({"type":"string", "minLength":1, "maxLength":40, "description":"任务编号，task 和 code 只传一项。"})
    }
    _ => json!({"type":"string", "minLength":1}),
  }
}

pub(crate) fn reference_sources() -> Value {
  json!([{"required":["reference_id"]}, {"required":["reference_ids"]},
    {"required":["reference_asset_id"]}, {"required":["reference_image_base64"]}])
}

fn schema(action: &str, required: &[&str], optional: &[&str]) -> Value {
  let properties: Map<_, _> = required
    .iter()
    .chain(optional)
    .map(|&key| (key.to_owned(), field(action, key)))
    .collect();
  let mut input = json!({"type":"object", "properties":properties, "required":required, "additionalProperties":false});
  if optional.contains(&"code") {
    // Older Board callers use code. Only one selector may identify the target.
    input["oneOf"] = json!([{"required":["task"]},{"required":["code"]}]);
  }
  match action {
    "muse_generate" => {
      // No reference is valid for text-only generation. Otherwise exactly one source is allowed.
      let sources = reference_sources();
      input["anyOf"] = json!([{"not":{"anyOf":sources}}, {"oneOf":sources}]);
    }
    "employee_update" => {
      input["anyOf"] = json!([{ "required":["name"] },{ "required":["description"] },{ "required":["handle"] },{ "required":["avatar"] },{ "required":["auto_swap"] },{ "required":["swap_mode"] }])
    }
    "employee_file_write" => {
      input["oneOf"] = json!([{"required":["text"]},{"required":["base64"]}])
    }
    "muse_extend_video" => {
      if optional.contains(&"asset_id") {
        input["oneOf"] = json!([{"required":["asset_id"]},{"required":["conversation_id"]}]);
      }
      input["not"] = json!({"required":["times","target_seconds"]});
      input["if"] = json!({"properties":{"mode":{"const":"directive"}},"required":["mode"]});
      input["then"] = json!({"required":["directive"]});
      input["else"] = json!({"not":{"required":["mode","directive"]}});
    }
    _ => {}
  }
  input
}

// A REST path supplies selectors that MCP must carry in the arguments object.
pub(crate) fn rest_body(action: &str, selectors: &[&str]) -> Value {
  let &(_, _, _, required, optional) = TOOLS
    .iter()
    .find(|t| t.0 == action)
    .expect("known REST tool");
  let body_fields = |keys: &'static [&'static str]| {
    keys
      .iter()
      .copied()
      .filter(|k| !selectors.contains(k))
      .collect::<Vec<_>>()
  };
  schema(action, &body_fields(required), &body_fields(optional))
}

pub fn tools(scope: &str) -> Value {
  Value::Array(TOOLS.iter().filter(|t| allows(scope,t.1)).map(|&(name,_,description,required,optional)| {
    json!({"name":name,"description":description,"inputSchema":schema(name,required,optional)})
  }).collect())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::collections::BTreeSet;

  #[test]
  fn discovery_matches_cli_and_has_complete_input_schemas() {
    let all = tools("staff");
    let all = all.as_array().unwrap();
    let names: Vec<_> = all.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names.len(), 34);
    assert_eq!(names.iter().collect::<BTreeSet<_>>().len(), 34);
    let cli = include_str!("../../cli/mcp.mjs");
    let entries = cli
      .split_once("Object.freeze([")
      .unwrap()
      .1
      .split_once(']')
      .unwrap()
      .0;
    let expected: Vec<_> = entries
      .split(',')
      .map(|s| s.trim().trim_matches('"'))
      .filter(|s| !s.is_empty())
      .collect();
    assert_eq!(names, expected);
    for tool in all {
      let schema = &tool["inputSchema"];
      assert!(!tool["description"].as_str().unwrap().is_empty());
      assert_eq!(schema["type"], "object");
      assert_eq!(schema["additionalProperties"], false);
      let props = schema["properties"].as_object().unwrap();
      assert!(props.values().all(|p| p.get("type").is_some()));
      for key in schema["required"].as_array().unwrap() {
        assert!(props.contains_key(key.as_str().unwrap()), "{tool}");
      }
      for internal in ["caller", "scope", "local_path", "token"] {
        assert!(!props.contains_key(internal));
      }
    }
  }

  #[test]
  fn shared_client_fields_and_limits_match_the_supported_inputs() {
    let all = tools("staff");
    let props = |name: &str| {
      &all
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap()["inputSchema"]["properties"]
    };
    assert_eq!(props("task_create")["prompt"]["maxLength"], 32000);
    assert_eq!(props("task_create")["title"]["maxLength"], 120);
    assert_eq!(props("task_reply")["message"]["maxLength"], 32000);
    for tool in ["task_create", "task_reply"] {
      assert!(props(tool).get("attachments").is_none());
      assert!(props(tool).get("revision").is_none());
    }
    assert_eq!(props("task_wait")["timeout_seconds"]["minimum"], 1);
    assert_eq!(props("task_create")["wait_seconds"]["minimum"], 0);
    assert_eq!(props("task_list")["before"]["maxLength"], 40);
    assert_eq!(props("employee_restore")["snapshot_id"]["maxLength"], 100);
    assert_eq!(props("employee_swap_retry")["swap_id"]["maxLength"], 100);
    assert_eq!(props("muse_get_job")["job_id"]["maxLength"], 100);
    assert_eq!(
      props("muse_generate")["reference_ids"]["items"]["maxLength"],
      100
    );
    assert_eq!(props("employee_create")["avatar"]["maximum"], u32::MAX);
  }

  #[test]
  fn every_scope_lists_exactly_the_operations_it_can_call() {
    let read = [
      "muse_status",
      "muse_get_job",
      "muse_list_jobs",
      "muse_get_extend",
      "employee_list",
      "employee_get",
      "task_get",
      "task_wait",
      "task_list",
    ];
    let writes = [
      "muse_generate",
      "muse_chat",
      "muse_cancel_job",
      "muse_extend_video",
      "muse_delete_output",
      "task_create",
      "task_reply",
      "task_cancel",
      "task_rerun",
    ];
    for &(name, ..) in TOOLS {
      let expected = if read.contains(&name) {
        "read"
      } else if writes.contains(&name) {
        "generate"
      } else {
        "staff"
      };
      assert_eq!(required(name), Some(expected), "{name}");
    }
    for (scope, count) in [
      ("read", 9),
      ("generate", 18),
      ("staff", 34),
      ("admin", 0),
      ("", 0),
    ] {
      let visible = tools(scope);
      let visible = visible.as_array().unwrap();
      assert_eq!(visible.len(), count);
      for &(name, ..) in TOOLS {
        assert_eq!(
          visible.iter().any(|t| t["name"] == name),
          allows(scope, required(name).unwrap()),
          "{scope}: {name}"
        );
      }
    }
    for invalid in [
      "",
      "_response",
      "access_create",
      "employee_swap",
      "employee_file_read ",
      "task_unknown",
      "MUSE_STATUS",
    ] {
      assert_eq!(required(invalid), None);
    }
  }

  #[test]
  fn rest_only_actions_are_authorized_but_never_advertised() {
    let all = tools("staff");
    for (name, scope) in [
      ("muse_reference", "generate"),
      ("muse_asset_content", "read"),
      ("muse_conversation", "read"),
      ("muse_cancel_extend", "generate"),
      ("employee_detach", "staff"),
    ] {
      assert_eq!(required(name), Some(scope));
      assert!(!all
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["name"] == name));
    }
  }

  #[test]
  fn task_aliases_file_inputs_and_media_selectors_are_unambiguous() {
    let list = tools("staff");
    let schema = |name: &str| {
      &list
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap()["inputSchema"]
    };
    for name in [
      "task_get",
      "task_wait",
      "task_cancel",
      "task_rerun",
      "task_reply",
    ] {
      let input = schema(name);
      assert_eq!(
        input["oneOf"],
        json!([{"required":["task"]},{"required":["code"]}])
      );
      for key in ["task", "code"] {
        assert_eq!(input["properties"][key]["type"], "string");
      }
    }
    assert_eq!(schema("task_reply")["required"], json!(["message"]));
    assert_eq!(
      schema("task_wait")["properties"]["timeout_seconds"]["maximum"],
      120
    );
    assert_eq!(
      schema("muse_get_job")["properties"]["wait_seconds"]["maximum"],
      50
    );
    assert_eq!(
      schema("muse_chat")["properties"]["attachments"]["maxItems"],
      6
    );
    assert_eq!(
      schema("muse_generate")["properties"]["reference_ids"]["maxItems"],
      6
    );
    assert_eq!(
      schema("employee_update")["properties"]["revision"]["minimum"],
      1
    );
    assert_eq!(
      schema("muse_extend_video")["oneOf"],
      json!([{"required":["asset_id"]},{"required":["conversation_id"]}])
    );
    assert_eq!(
      schema("employee_set_account")["properties"]["account"]["type"],
      json!(["string", "null"])
    );
    assert_eq!(
      schema("employee_file_write")["oneOf"],
      json!([{"required":["text"]},{"required":["base64"]}])
    );
    assert_eq!(schema("employee_import")["required"], json!(["data"]));
    assert_eq!(
      schema("employee_export")["properties"]["snapshot_id"]["type"],
      "string"
    );
  }
}
