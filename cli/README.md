# Muse Board 本地 CLI 和 MCP 接口

在 Muse Board 中开启本地 MCP，复制界面显示的地址和客户端令牌。CLI 使用 Node.js 22 的内置模块，无需安装 npm 包。命令从仓库根目录运行。

~~~powershell
$env:Path = "$(Resolve-Path ./cli);$env:Path"
muse-board --version
muse-board login --url http://127.0.0.1:19732/mcp
muse-board status --json
~~~

Linux 和 macOS 可用以下命令。也可直接用 `node cli/muse-board.mjs` 代替 `muse-board`。保留整个仓库目录结构，版本号从根目录的 `package.json` 读取。

~~~sh
chmod +x cli/muse-board
export PATH="$PWD/cli:$PATH"
muse-board login
muse-board employees
~~~

### 连接与凭据

- 默认地址为 `http://127.0.0.1:19732/mcp`。优先级从高到低为 `--url`、`MUSE_BOARD_MCP_URL`、`MUSE_BOARD_URL`、`MUSE4AI_URL`、已保存地址、默认地址。仅接受本机回环地址，根路径和 `/v1` 会归一到 `/mcp`。请求不跟随重定向。
- 调用时按顺序读取 `MUSE_BOARD_MCP_TOKEN`、`MUSE_BOARD_TOKEN`、`MUSE_BOARD_KEY`、`MUSE4AI_KEY`、同一端点保存的令牌。自动化可直接注入`MUSE_BOARD_MCP_URL` 和 `MUSE_BOARD_MCP_TOKEN`，跳过登录。
- `login` 默认从终端隐藏输入，或用 `login --key -` 接收标准输入的首行。直接使用 `--key <值>` 可能留在历史记录和进程列表中。默认通过 `muse_status` 后才保存，`--no-check` 跳过验证。
- 配置是含令牌的明文 JSON。Windows 默认在 `%APPDATA%\muse-board\cli.json`，依赖用户目录的访问控制。Unix 默认在 `$XDG_CONFIG_HOME/muse-board/cli.json` 或 `~/.config/muse-board/cli.json`，权限为 0600。可用 `MUSE_BOARD_CONFIG` 或兼容变量 `MUSE4AI_CONFIG` 指定独立路径。登录会替换该文件，退出会删除该文件，请勿指向其他客户端的配置。退出后环境变量仍有效，撤销令牌需在服务端操作。

### 19 个命令

全局开关支持 `--json`、`--url`、`--help/-h`、`--version/-V` 和 `--lang en|zh`。帮助说明仅支持中文和英文，其他语言回退到英文，诊断信息使用英文，服务端内容原样显示。用 `--` 分隔以连字符开头的正文。员工标识和账号标识以服务端列表为准。下表方括号表示可选参数。

| 命令 | 调用或行为 |
| --- | --- |
| `status` | `muse_status` |
| `employees` | `employee_list` |
| `employee E` | `employee_get` |
| `assign E 文本 [--title 标题] [--request-id ID] [--wait] [--timeout 秒]` | `task_create`，未指定请求编号时生成 UUID |
| `task C` | `task_get`，显示任务和可选项 |
| `wait C [--timeout 秒]` | `task_wait`，超时为 0 时仅查一次当前状态 |
| `reply C 文本 [--wait] [--timeout 秒]` | `task_reply`，可用 `--pick 序号` 代替文本 |
| `cancel C` | `task_cancel` |
| `rerun C [--wait] [--timeout 秒]` | `task_rerun`，确认允许再次执行后使用 |
| `tasks [--employee E] [--status 状态] [--limit 1..100] [--before C]` | `task_list` |
| `sync E` | `employee_sync` |
| `files E` | `employee_files` |
| `cat E 相对路径` | `employee_file_read`，按原始字节写出 |
| `export E [-o 文件] [--snapshot ID] [--force]` | `employee_export`，默认写入当前目录的 E.zip，已有文件需显式覆盖 |
| `import 文件 [--name 名称]` | `employee_import`，文件为 `-` 时读二进制标准输入 |
| `accounts` | `account_list` |
| `swap E --to A [--merge|--clean]` | `employee_set_account`，只修改本机绑定和档案。向远端写入或迁移请在员工页预览并确认 |
| `login [--key 值] [--no-check]` | 验证并保存本地配置 |
| `logout` | 删除本地配置 |

~~~sh
# 以下编号、员工与文本为示例。实际派单会创建任务。
printf '%s\n' '整理测试样例' | muse-board assign demo - --request-id demo-001
muse-board wait V-3 --timeout 90 --json
muse-board task V-3
muse-board reply V-3 --pick 2 --wait --timeout 60
muse-board files demo
muse-board cat demo IDENTITY.md --json
muse-board export demo --out ./demo.zip
~~~

- `assign` 和 `reply` 用 `-` 读取 UTF-8 标准输入，仅移除末尾一个换行。正文最多 32000 个 UTF-16 代码单元，标题最多 120 个。请求编号为 1 至 100 个可打印 ASCII 字符，不能全为空格。同一派单重试时应复用相同的请求编号和内容，去重由服务端负责。CLI 不自动重发写操作。
- 派单、回复和重跑默认只输出公开编号 `code`。等待时，标准输出仅含答案，状态、媒体和选项写入标准错误。选项按显示顺序从 1 开始。续答前重新查询任务，发送标签原文。可直接传标签作为回复。
- `--timeout` 以秒计，范围为 0 到 86400，仅在等待时生效。默认持续等待，每次向服务端最多请求 50 秒。Ctrl+C 和超时都不会发出取消请求。遇到 `needs_review` 请回到应用核对再决定是否重跑。
- `--json` 输出单个 JSON，通常保留接口原始对象。等待返回 `{task,timed_out}`，文件读取返回 `{file:{path,bytes,sha256,encoding,text或base64}}`，写入 ZIP 返回 `{file,bytes}`。错误返回 `{error:{code,title}}`。`export -o -` 即使配合 `--json` 也以二进制输出成功结果。Windows 旧版 PowerShell 请用 `-o 文件` 避免管道转码。
- 退出码 0 表示调用成功，1 表示参数、权限或工具拒绝，2 表示连接、协议或服务错误，3 表示等待得到失败、取消、待核对或换绑失败，4 表示等待超时。


## MCP 对接

客户端向本地端点发送 HTTP POST，请求头为 `Authorization: Bearer <token>` 和 `Content-Type: application/json`。传输使用 JSON-RPC 2.0。示例查询如下。

~~~json
{"jsonrpc":"2.0","id":"demo-1","method":"tools/call","params":{"name":"task_get","arguments":{"task":"V-3"}}}
~~~

~~~json
{"jsonrpc":"2.0","id":"demo-1","result":{"structuredContent":{"task":{"id":"V-3","code":"V-3","prompt":"示例","status":"done","result":{"text":"请选择","files":[]},"choices":["甲","乙"]}}}}
~~~

响应须回传请求 `id`。优先解析 `result.structuredContent`，也接受 `result.content` 中 `type: "text"` 的 JSON 字符串。`error` 或 `result.isError: true` 表示调用失败。任务参数使用 `task`，Board 兼容旧参数 `code`，二选一。CLI 请求 `MCP-Protocol-Version: 2025-06-18` 以获取结构化结果。任务列表和员工列表分别读取 `tasks`、`employees`。支持顶层 `choices`、`{label}` 选项及 `result.choices[].options`。如果有 `actions`，必须包含 `reply` 才能按序号回复。

在仓库根目录用 Node 22 调用其他同名工具的示例。模块只使用显式传入的连接信息，不读登录配置。

~~~js
import { createClient, tools } from "./cli/mcp.mjs";
const call = createClient({
  url: process.env.MUSE_BOARD_MCP_URL,
  token: process.env.MUSE_BOARD_MCP_TOKEN,
});
console.log(tools);
console.log(await call("task_list", { employee: "demo", limit: 10 }));
~~~

### 33 项同名工具与导入扩展

下表列出客户端支持的名称和参数约定。`?` 表示可选，`—` 表示空对象。脚本调用时参数原样透传。实际开放的能力、权限和参数校验由服务端决定，可通过同一端点的 `tools/list` 核对。CLI 本身只走 MCP。

| 工具 | arguments 字段 |
| --- | --- |
| `muse_status` | — |
| `muse_generate` | kind, prompt, account?, site?, repeat?, reference_asset_id?, reference_id?, reference_ids?, reference_image_base64?, request_id?, wait_seconds? |
| `muse_chat` | prompt, attachments?, conversation_id?, account?, request_id?, wait_seconds? |
| `muse_get_job` | job_id, wait_seconds?, after_version? |
| `muse_list_jobs` | status?, limit?, cursor? |
| `muse_cancel_job` | job_id |
| `muse_extend_video` | asset_id 或 conversation_id, mode?, directive?, times?, target_seconds?, request_id?, wait_seconds? |
| `muse_get_extend` | chain_id, wait_seconds? |
| `muse_delete_output` | asset_id |
| `employee_list` | — |
| `employee_get` | employee |
| `employee_create` | name, handle?, description?, avatar?, swap_mode?, auto_swap?, account? |
| `employee_update` | employee, name?, handle?, description?, avatar?, swap_mode?, auto_swap?, revision? |
| `employee_delete` | employee, confirm_name, revision? |
| `employee_sync` | employee, revision?，读取绑定账号的远端档案，本机编辑冲突需先在员工页处理 |
| `employee_files` | employee |
| `employee_file_read` | employee, path，读取 text 或 base64，也支持 file 包装 |
| `employee_file_write` | employee, path, text 或 base64, revision? |
| `employee_snapshots` | employee |
| `employee_restore` | employee, snapshot_id, revision? |
| `employee_set_account` | employee, account, mode?, revision?，传 null 解绑，模式取 merge 或 clean |
| `employee_swaps` | employee |
| `employee_swap_retry` | employee, swap_id, mode?, revision? |
| `employee_swap_undo` | employee, swap_id, revision? |
| `account_list` | — |
| `employee_export` | employee, snapshot_id?，返回 download_url 和 download_expires_at，10 分钟内有效，撤销签发密钥或停止本机服务后失效 |
| `task_create` | employee, prompt, request_id?, title?, autonomous?, wait_seconds? |
| `task_reply` | task, message, wait_seconds?, request_id? |
| `task_cancel` | task |
| `task_rerun` | task, request_id? |
| `task_get` | task |
| `task_wait` | task, timeout_seconds? |
| `task_list` | employee?, status?, limit?, before? |
| `employee_import` （额外） | data, name?，data 是 ZIP 原始字节的 Base64 |

导入使用 ZIP 的 Base64，导出从本机限时链接下载指定版本，兼容旧版 Base64 返回值。请勿分享下载链接。Base64 会增加约三分之一体积。使用 Board 独立密钥时请求体上限为 32 MiB，ZIP 经编码后还需为 JSON 字段留出空间。

### REST 与上游客户端

带客户端 Bearer 密钥读取 `GET /v1/openapi.json`。OpenAPI 3.1 描述 35 个路径模板和 45 个操作。`x-required-scope` 表示最低权限，`x-mcp-tools` 只列可发现的对应工具。权限从低到高为 `read`、`generate`、`staff`，作业和任务还需要属于同一调用方。

| 场景 | Board 接口约定 |
| --- | --- |
| 派单 | `POST /v1/tasks` 接收 `{"employee":"editor","prompt":"整理文案","request_id":"demo-001"}`。也支持上游 CLI 的 `Idempotency-Key` 请求头，两处同时指定时必须一致。重试保持内容不变。 |
| 查询与等待 | `GET /v1/tasks` 默认 20 条。`GET /v1/tasks/{code}/wait?timeout=50` 默认等待 50 秒，范围 0 到 120 秒。返回 `{task}`，按状态判断是否结束。CLI 等待时另输出 `timed_out`。 |
| 创作与媒体 | `POST /v1/jobs` 的聊天请求返回 `{job}`，图片和视频请求返回 `{jobs,batch_id,replayed}`。作业和续接用 JSON 的 `request_id` 去重。使用同一密钥获取相对路径 `download_url`。聊天最多 6 个附件，当前仅支持 Muse。 |
| 版本与文件 | `GET /v1/employees/{ref}/export?snapshot=ID` 直接返回 ZIP，`POST /v1/employees/{ref}/export-link?snapshot=ID` 签发指定版本的下载链接。文件 GET 返回 UTF-8 文本或原始字节。HEAD 无正文。 |
| 错误 | 成功状态为 200。请求被拒绝、资源不可用或版本冲突返回 400，密钥无效或受限返回 401，权限不足或链接失效返回 403。签名下载还可能返回 429 或 503。除 HEAD 外，错误正文为 `{"error":"..."}`。 |

基线为 Muse4AI 2.1.1-beta.4（d3ff10e）。原版 CLI 的 `login` 限定其自身的密钥格式，测试通过隔离环境变量连接。它依赖错误正文中的 `code`，遇到 Board 的 `{error}` 可能退出 2。原版 `reply --pick` 只识别 `result.choices[].options`，Board 任务返回顶层 `choices`。Board CLI 两种结构均支持。使用原版 CLI 时可使用 `reply` 直接传标签。

## 验证和实验性 Linux x64 构建

运行 `node --test tests/workspace-cli.test.mjs tests/workspace-clients.test.mjs` 验证 CLI。设置 `MUSE4AI_REFERENCE_CLI` 为本地原版 `desktop/cli/muse4ai.mjs` 的绝对路径可同时运行原版客户端，未设置时仅跳过该对照用例。测试启动临时回环服务并隔离配置，核对请求编号、等待和退出码、同步、换绑、二进制与快照选择。真实服务的持久化去重、权限撤销和文件内容需要另做集成验证。

在 Linux x86_64 的独立构建目录执行以下命令。需要 Node 22.18 以上的 22.x、npm、Rust stable 1.90 以上和 Cargo。以 Ubuntu 24.04 为例，先安装开发依赖。

~~~sh
sudo apt-get install build-essential pkg-config curl wget file libssl-dev libwebkit2gtk-4.1-dev \
  libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libxkbcommon-dev \
  libxcb1-dev libxcb-randr0-dev libxcb-shm0-dev libxcb-xfixes0-dev libpipewire-0.3-dev \
  libclang-dev libgbm-dev libwayland-dev patchelf
bash scripts/build-linux.sh
~~~

脚本运行 `npm ci`、Node 测试和 Tauri release 构建，使用仓库锁文件。Tauri 的 `beforeBuildCommand` 负责前端构建。默认产物目录为 `src-tauri/target/release/bundle/deb/` 和 `src-tauri/target/release/bundle/appimage/`。首次构建需要网络下载依赖和打包工具。该脚本只打包桌面应用，CLI 按上文从源码运行。未包含 Linux sing-box、签名和发布流程。Linux 桌面、托盘、截图与窗口控制能力需在目标桌面环境单独验证。
