import { randomUUID } from "node:crypto";

export const tools = Object.freeze([
  "muse_status", "muse_generate", "muse_chat", "muse_get_job", "muse_list_jobs",
  "muse_cancel_job", "muse_extend_video", "muse_get_extend", "muse_delete_output",
  "employee_list", "employee_get", "employee_create", "employee_update", "employee_delete",
  "employee_sync", "employee_files", "employee_file_read", "employee_file_write",
  "employee_snapshots", "employee_restore", "employee_set_account", "employee_swaps",
  "employee_swap_retry", "employee_swap_undo", "account_list", "employee_export",
  "task_create", "task_reply", "task_cancel", "task_rerun", "task_get", "task_wait", "task_list",
  "employee_import",
]);

export function usage(message) {
  throw Object.assign(new Error(message), { exit: 1 });
}

export function endpoint(raw = "http://127.0.0.1:19732/mcp") {
  let url;
  try { url = new URL(raw); } catch { usage("Invalid MCP URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    usage("Use a local MCP URL without credentials, query or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") || "/mcp";
  return url.href;
}

export function createClient({ url, token }) {
  const address = endpoint(url);
  if (!/^[\x21-\x7e]+$/.test(token ?? "")) usage("Set MUSE_BOARD_MCP_TOKEN or run muse-board login");
  return async function call(name, args = {}, timeoutMs = 90_000) {
    if (!tools.includes(name)) usage("Unknown Muse Board tool");
    const id = randomUUID();
    // A transport failure may occur after a mutation has already been committed.
    const response = await fetch(address, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      // The upstream default (2025-03-26) may return only a human-readable summary.
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    if (!response.ok) {
      const message = "MCP HTTP " + response.status;
      if (response.status < 500 && response.status !== 429) usage(message);
      throw new Error(message);
    }
    const packet = await response.json();
    if (packet.id !== id || packet.jsonrpc !== "2.0") throw new Error("Unexpected JSON-RPC response");
    const result = packet.result;
    const text = result?.content?.find(part => part.type === "text")?.text;
    if (packet.error || result?.isError) {
      const problem = result?.structuredContent?.error;
      const reason = packet.error?.message || problem?.detail || text || "Tool rejected the request";
      const message = String(reason).replaceAll(token, "[redacted]");
      if ((packet.error && packet.error.code !== -32602) || problem?.status === 429 || problem?.status >= 500) {
        throw new Error(message);
      }
      usage(message);
    }
    if (result?.structuredContent != null) return result.structuredContent;
    try { return JSON.parse(text); } catch { throw new Error("Expected an MCP JSON result"); }
  };
}
