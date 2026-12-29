---
name: muse-board
description: Use Muse Board MCP to check jobs, generate images or videos, continue chats and manage employee tasks. 通过 Muse Board 查询作业、生成图片或视频、继续会话和跟进员工任务。
---

# Muse Board

## 中文

使用客户端已连接的 Muse Board MCP。先查看 `tools/list` 公布的工具和参数，再用 `muse_status` 检查服务。若尚未连接，请用户在 Board 中启用本机 MCP，在客户端配置「Agent 连接」显示的地址并完成授权。不要索取、回显或保存密钥。

- **只查进度**。先用 `muse_list_jobs` 定位当前调用方的作业，再用 `muse_get_job` 传入 `job_id`。用户问“上一张图做好了吗”时，不要再次生成。返回状态、编号和实际可用的产物。
- **生成或对话**。确认用户已授权消耗额度。调用 `muse_generate` 时传 `kind`（`image` 或 `video`）和 `prompt`，参考素材只选一种来源。对话使用 `muse_chat`，追问沿用 `conversation_id`。每次新请求生成唯一的 `request_id`，重试相同请求沿用原值。超时先查原作业，遇到 `needs_review` 请用户处理。
- **员工任务**。用 `employee_list` 核对员工身份，重名时先消除歧义。用 `task_create` 传入 `employee`、`prompt` 和唯一的 `request_id`。用 `task_get` 按 `code` 查看任务，追问用 `task_reply` 传原编号和 `message`。遇到需要批准的选项，向用户展示原文并等待选择。

## English

Use the connected Muse Board MCP server. Inspect the tools and schemas exposed by `tools/list` and check `muse_status`. If disconnected, ask the user to enable local MCP in Board, enter the endpoint from Agent connections in their client and authorize it there. Never request, echo or store a key.

- **Check progress.** Find the caller’s job with `muse_list_jobs`, then pass its `job_id` to `muse_get_job`. For “Is my last image ready?” report the status, ID and available outputs without generating another image.
- **Generate or chat.** Verify authorization to spend quota. Call `muse_generate` with `kind` (`image` or `video`), `prompt` and at most one reference source. Use `muse_chat` for chat and reuse `conversation_id` for follow-ups. Assign a unique `request_id` to each new request and reuse it for identical retries. Check the original job after a timeout. Hand `needs_review` back to the user.
- **Delegate.** Resolve the employee with `employee_list` and clarify ambiguous names. Send `employee`, `prompt` and a unique `request_id` to `task_create`. Check `task_get` by `code` and continue with `task_reply` using the same code and a `message`. Show approval choices verbatim and wait for the user to decide.

| MCP | 示例参数 / Example arguments | 权限 / Scope |
| --- | --- | --- |
| `muse_list_jobs` | `{"limit":5}` | read |
| `muse_get_job` | `{"job_id":"<job ID>","wait_seconds":15}` | read |
| `task_get` | `{"code":"<task code>"}` | read |
| `task_reply` | `{"code":"<task code>","message":"请给出摘要 / Summarize the findings","request_id":"<new UUID>"}` | generate |
