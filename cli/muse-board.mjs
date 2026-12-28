#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createClient, endpoint, usage } from "./mcp.mjs";

const env = process.env;
const root = process.platform === "win32" ? env.APPDATA || join(homedir(), "AppData", "Roaming")
  : env.XDG_CONFIG_HOME || join(homedir(), ".config");
const config = resolve(env.MUSE_BOARD_CONFIG || env.MUSE4AI_CONFIG || join(root, "muse-board", "cli.json"));
const waitFlags = "[--wait] [--timeout <seconds>]";
const commands = {
  status: "", employees: "", employee: "<employee>",
  assign: "<employee> <prompt|-> [--request-id <id>] [--title <text>] " + waitFlags,
  task: "<code>", wait: "<code> [--timeout <seconds>]",
  reply: "<code> [message|-|--pick <n>] " + waitFlags,
  cancel: "<code>", rerun: "<code> " + waitFlags,
  tasks: "[--employee <employee>] [--status <state>] [--limit <n>] [--before <code>]",
  sync: "<employee>", files: "<employee>", cat: "<employee> <path>",
  export: "<employee> [--out <file|->] [--snapshot <id>] [--force]", import: "<file|-> [--name <name>]",
  accounts: "", swap: "<employee> --to <account> [--merge|--clean]",
  login: "[--key <key|->] [--no-check]", logout: "",
};
const descriptions = {
  status: ["查看服务与权限", "Show service status and permissions"],
  employees: ["列出员工", "List employees"],
  employee: ["查看员工资料", "Show an employee"],
  assign: ["派发任务，重试时复用请求编号", "Assign a task and reuse its request ID on retry"],
  task: ["查看任务和回复选项", "Show a task and reply options"],
  wait: ["等待并输出任务结果", "Wait for the task and print its answer"],
  reply: ["发送追问或选择一项回复", "Send a follow-up or pick an option"],
  cancel: ["请求取消任务", "Request cancellation"],
  rerun: ["重新派发任务", "Run a task again"],
  tasks: ["按员工或状态查询任务", "List tasks by employee or status"],
  sync: ["从绑定账号同步档案", "Sync the profile from the linked account"],
  files: ["列出档案文件", "List profile files"],
  cat: ["输出文件原始内容", "Print the original file bytes"],
  export: ["导出当前档案或指定快照", "Export the current profile or a snapshot"],
  import: ["从 ZIP 新建未绑定员工", "Create an unbound employee from a ZIP"],
  accounts: ["列出账号", "List accounts"],
  swap: ["更换绑定账号", "Change the linked account"],
  login: ["保存本机连接配置", "Save the local connection settings"],
  logout: ["删除本机连接配置", "Remove the local connection settings"],
};
const options = {};
for (const name of "help version json wait clean merge force no-check".split(" ")) options[name] = { type: "boolean" };
for (const name of "url lang key title timeout request-id employee status limit before out snapshot name to pick".split(" ")) {
  options[name] = { type: "string" };
}
options.help.short = "h";
options.version.short = "V";
options.out.short = "o";
const argv = process.argv.slice(2);
let json = argv.includes("--json");
let token;

function print(data, plain) {
  console.log(json ? JSON.stringify(data) : plain ?? JSON.stringify(data, null, 2));
}

function list(data, field, columns) {
  const rows = data[field] ?? data;
  if (json || !Array.isArray(rows) || !rows.length) return print(data);
  const lines = rows.map(row => typeof row === "string" ? row : columns(row).join("\t"));
  if (data.next_before) console.error("--before " + data.next_before);
  print(data, lines.join("\n"));
}

function parse() {
  let parsed;
  try { parsed = parseArgs({ args: argv, options, allowPositionals: true }); }
  catch { usage("Invalid option or missing value. See muse-board --help"); }
  const { values: flags, positionals: [cmd, ...args] } = parsed;
  json = !!flags.json;
  if (flags.version || flags.help || cmd === "help") return { flags, cmd: "help" };
  if (!cmd || !Object.hasOwn(commands, cmd)) usage("Unknown command. See muse-board --help");
  const allowed = commands[cmd].match(/--[a-z-]+/g) ?? [];
  for (const [name, value] of Object.entries(flags)) {
    if (!["url", "lang", "json"].includes(name) && !allowed.includes("--" + name)) usage("Unexpected --" + name);
    if (typeof value === "string" && !value.trim()) usage("Missing --" + name + " value");
  }
  const required = ["status", "employees", "accounts", "tasks", "login", "logout"].includes(cmd) ? 0
    : cmd === "assign" || cmd === "cat" || (cmd === "reply" && !flags.pick) ? 2 : 1;
  if (args.length !== required || args.some(s => !s.trim())) {
    usage("Check arguments for muse-board " + cmd + " " + commands[cmd]);
  }
  for (const [name, min, max] of [["pick", 1, 400], ["timeout", 0, 86400], ["limit", 1, 100]]) {
    const n = flags[name];
    if (n === undefined) continue;
    if (!/^\d+$/.test(n) || +n < min || +n > max) usage("--" + name + " must be " + min + ".." + max);
    flags[name] = +n;
  }
  if (cmd === "swap" && (!flags.to || (flags.merge && flags.clean))) usage("Use --to and at most one of --merge, --clean");
  if (flags["request-id"] && !/^[ -~]{1,100}$/.test(flags["request-id"])) usage("--request-id needs 1 to 100 printable ASCII characters");
  if (flags.title?.length > 120) usage("--title exceeds 120 characters");
  return { cmd, args, flags };
}

function savedConfig() {
  try {
    const info = lstatSync(config);
    if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) usage("CLI config must be private (0600)");
    return JSON.parse(readFileSync(config, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    if (error instanceof SyntaxError) usage("Invalid CLI config JSON");
    throw error;
  }
}

// Replace a previous login or export only once all the bytes are on disk.
function save(file, bytes, replace) {
  const target = replace ? file + "." + randomUUID() + ".tmp" : file;
  try {
    writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
    if (replace) renameSync(target, file);
  } catch (error) {
    if (error.code === "EEXIST") usage("File exists. Use --force to replace it");
    if (replace) { try { unlinkSync(target); } catch {} }
    throw error;
  }
}

async function readKey(key) {
  if (key && key !== "-") {
    console.error("Warning: --key may be recorded in shell history");
    return key;
  }
  if (!process.stdin.isTTY) return readFileSync(0, "utf8").split(/\r?\n/)[0];
  const muted = new Writable({ write(chunk, encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  rl.on("SIGINT", () => process.exit(130));
  process.stderr.write("Muse Board MCP token: ");
  try { return await rl.question(""); }
  finally { rl.close(); process.stderr.write("\n"); }
}

function message(value) {
  const text = value === "-" ? readFileSync(0, "utf8").replace(/\r?\n$/, "") : value;
  if (!text.trim()) usage("Empty message");
  if (text.length > 32000) usage("Message exceeds 32000 characters");
  return text;
}

function decode(data) {
  if (typeof data !== "string") throw new Error("Missing base64 data");
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) throw new Error("Invalid base64 data");
  return bytes;
}

function choices(task) {
  const items = task.choices ?? task.result?.choices ?? [];
  const groups = Array.isArray(items) ? items : [items];
  return groups.flatMap(item => Array.isArray(item?.options) ? item.options : item?.options === undefined ? [item] : [])
    .map(item => typeof item === "string" ? item : item?.label)
    .filter(label => typeof label === "string" && label.trim());
}

function canReply(task) {
  if (task.actions == null) return success.includes(task.status);
  return Array.isArray(task.actions) && task.actions.includes("reply");
}

function asTask(data) {
  const task = data.task ?? data;
  if (!(task.code || task.id) || !task.status) throw new Error("Invalid task response");
  return task;
}

function showTask(task, detail = false) {
  const code = task.code ?? task.id;
  const result = task.result ?? {};
  const error = result.error ?? task.error;
  const status = [code, task.status, error?.message ?? error].filter(Boolean).join(" · ");
  if (detail) {
    console.log(status);
    if (task.prompt) console.log(task.prompt);
    if (task.turns) console.log(JSON.stringify(task.turns, null, 2));
  } else console.error(status);
  const text = result.content ?? result.text;
  if (text) console.log(text);
  const media = result.media ?? result.files;
  if (media?.length) console.error(JSON.stringify(media));
  const options = choices(task);
  options.forEach((label, i) => console.error((i + 1) + ". " + label));
  if (options.length && canReply(task)) console.error("muse-board reply " + code + " --pick <n>");
}

const success = ["done", "completed", "succeeded", "waiting_reply", "waiting_input"];
const ended = [...success, "failed", "error", "cancelled", "canceled", "needs_review", "unknown"];

async function waitFor(call, code, timeout, task) {
  const end = timeout == null ? Infinity : performance.now() + timeout * 1000;
  if (timeout === 0 && !task) {
    try { task = asTask(await call("task_get", { task: code }, 5000)); }
    catch (error) { if (error.name !== "TimeoutError") throw error; }
  }
  while (!ended.includes(task?.status)) {
    const remaining = end - performance.now();
    if (remaining <= 0) break;
    const seconds = Math.min(50, Math.ceil(remaining / 1000));
    const requestLimit = (seconds + 10) * 1000;
    const start = performance.now();
    try {
      const result = await call("task_wait", { task: code, timeout_seconds: seconds }, Math.ceil(Math.min(remaining, requestLimit)));
      task = asTask(result);
    } catch (error) {
      if (error.name === "TimeoutError" && remaining <= requestLimit) break;
      throw error;
    }
    // Some Board versions return the current state immediately instead of long polling.
    const pause = Math.min(start + 250, end) - performance.now();
    if (pause > 0 && !ended.includes(task.status)) await sleep(pause);
  }
  const pending = !ended.includes(task?.status);
  if (json) print({ task: task ?? { code }, timed_out: pending });
  else {
    if (task) showTask(task);
    if (pending) console.error(code + " timed out. The task was not cancelled.");
  }
  return pending ? 4 : success.includes(task.status) ? 0 : 3;
}

async function main() {
  const { cmd, args, flags: f } = parse();
  if (cmd === "help") {
    if (f.version) {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
      return print({ version }, version);
    }
    const lang = f.lang ?? env.MUSE_BOARD_LANG ?? env.MUSE4AI_LANG ?? env.LC_ALL ?? env.LC_MESSAGES ?? env.LANG ?? "en";
    const zh = /^zh/i.test(lang);
    const [heading, hint] = zh ? ["用法", [
      "用 - 从标准输入读取正文。reply 可传文本或从 1 开始的 --pick 序号。",
      "--wait 等待结果，--timeout 以秒计。Ctrl+C 只停止等待。",
      "export -o - 将 ZIP 写入标准输出。swap 默认 --merge，--clean 可能删除文件。",
    ]] : ["Usage", [
      "Use - to read text from stdin. For reply, supply a message or --pick starting at 1.",
      "--wait waits for the result. --timeout uses seconds. Ctrl+C only stops waiting.",
      "export -o - writes ZIP to stdout. swap defaults to --merge. --clean may delete files.",
    ]];
    console.log(heading + ": muse-board <command> [--json] [--url <url>] [--lang en|zh] [-h] [-V]");
    for (const [name, syntax] of Object.entries(commands)) {
      console.log("  " + name + " " + syntax + "  " + descriptions[name][zh ? 0 : 1]);
    }
    console.log(hint.join("\n"));
    return;
  }
  if (cmd === "logout") {
    let removed = true;
    try { unlinkSync(config); } catch (error) {
      if (error.code !== "ENOENT") throw error;
      removed = false;
    }
    return print({ config, removed });
  }
  const saved = savedConfig();
  const url = endpoint(f.url || env.MUSE_BOARD_MCP_URL || env.MUSE_BOARD_URL || env.MUSE4AI_URL || saved.url);
  const envKey = env.MUSE_BOARD_MCP_TOKEN || env.MUSE_BOARD_TOKEN || env.MUSE_BOARD_KEY || env.MUSE4AI_KEY;
  const savedKey = saved.url && endpoint(saved.url) === url ? saved.key : undefined;
  token = (cmd === "login" ? await readKey(f.key) : envKey || savedKey)?.trim();
  const call = createClient({ url, token });
  const [ref, value] = args;
  const employee = { employee: ref };
  const slow = 600_000;
  switch (cmd) {
    case "login": {
      const who = f["no-check"] ? null : (await call("muse_status")).key;
      mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
      save(config, JSON.stringify({ url, key: token }), true);
      return print({ saved: true, config, url, key_name: who?.name ?? null, scope: who?.scope ?? null });
    }
    case "status": return print(await call("muse_status"));
    case "employees": return list(await call("employee_list"), "employees", e => [e.handle ?? e.id, e.name, e.status, e.description]);
    case "employee": return print(await call("employee_get", employee));
    case "accounts": return list(await call("account_list"), "accounts", a => [a.alias ?? a.name ?? a.id, a.group ?? a.status, a.employee?.name]);
    case "files": return list(await call("employee_files", employee), "files", file => [file.path, file.bytes, file.group]);
    case "sync": return print(await call("employee_sync", employee, slow));
    case "tasks": {
      const data = await call("task_list", { employee: f.employee, status: f.status, limit: f.limit, before: f.before });
      return list(data, "tasks", t => [t.code ?? t.id, t.employee?.handle ?? t.employeeId, t.status, t.title ?? t.prompt]);
    }
    case "task": {
      const data = await call("task_get", { task: ref });
      return json ? print(data) : showTask(asTask(data), true);
    }
    case "cancel": return print(await call("task_cancel", { task: ref }));
    case "wait": return waitFor(call, ref, f.timeout);
    case "assign":
    case "reply":
    case "rerun": {
      let data;
      if (cmd === "assign") {
        data = await call("task_create", { ...employee, prompt: message(value), title: f.title,
          request_id: f["request-id"] ?? randomUUID() });
      } else if (cmd === "reply") {
        let text;
        if (f.pick) {
          const latest = asTask(await call("task_get", { task: ref }));
          text = choices(latest)[f.pick - 1];
          if (!canReply(latest) || !text) usage("That option is unavailable. Check muse-board task " + ref);
        } else text = message(value);
        data = await call("task_reply", { task: ref, message: text });
      } else data = await call("task_rerun", { task: ref });
      const task = asTask(data);
      const code = task.code ?? task.id;
      return f.wait ? waitFor(call, code, f.timeout, task) : print(data, code);
    }
    case "swap": {
      const data = await call("employee_set_account", { ...employee, account: f.to, mode: f.clean ? "clean" : "merge" }, slow);
      print(data);
      const status = (data.swap ?? data).status;
      if (data.swap) return success.includes(status) ? 0 : 3;
      return ["failed", "error"].includes(status) ? 3 : 0;
    }
    case "cat": {
      const data = await call("employee_file_read", { ...employee, path: value }, slow);
      const file = data.file ?? data;
      const text = typeof file === "string" ? file : file.text ?? file.content;
      const bytes = typeof text === "string" ? Buffer.from(text) : decode(file.base64 ?? file.data);
      if (!json) { process.stdout.write(bytes); return; }
      const content = typeof text === "string" ? { encoding: "utf8", text } : { encoding: "base64", base64: bytes.toString("base64") };
      return print({ file: { path: value, bytes: bytes.length, sha256: file.sha256 ?? null, ...content } });
    }
    case "export": {
      const data = await call("employee_export", { ...employee, snapshot_id: f.snapshot }, slow);
      let bytes;
      if (data.data != null) {
        bytes = decode(data.data);
      } else {
        const source = new URL(url);
        const link = new URL(data.download_url, source);
        // Board advertises its bound IPv4 address even when the CLI uses localhost.
        if (source.hostname === "localhost") source.hostname = "127.0.0.1";
        if (link.origin !== source.origin || link.username || link.password || link.hash ||
            !/^\/v1\/employees\/[^/]+\/export$/.test(link.pathname) ||
            link.searchParams.get("snapshot") !== (f.snapshot ?? null) || link.searchParams.getAll("snapshot").length > 1) {
          throw new Error("Invalid employee export link");
        }
        // Download links need no bearer key. Never follow a redirect with a signed URL.
        const response = await fetch(link, { redirect: "error", signal: AbortSignal.timeout(slow) });
        if (!response.ok) throw new Error("Export HTTP " + response.status);
        if (response.headers.get("content-type")?.split(";")[0].trim() !== "application/zip") {
          throw new Error("Expected a ZIP archive");
        }
        bytes = Buffer.from(await response.arrayBuffer());
      }
      if (!bytes.length) throw new Error("Empty archive");
      if (f.out === "-") { process.stdout.write(bytes); return; }
      const file = resolve(f.out ?? ref.replace(/[\\/:*?"<>|]/g, "_") + ".zip");
      save(file, bytes, f.force);
      return print({ file, bytes: bytes.length }, file);
    }
    case "import": {
      const data = readFileSync(ref === "-" ? 0 : ref).toString("base64");
      if (!data) usage("Empty archive");
      return print(await call("employee_import", { data, name: f.name }, slow));
    }
  }
}

try {
  process.exitCode = (await main()) ?? 0;
} catch (error) {
  const exit = error.exit ?? (["ENOENT", "EACCES", "EPERM", "EISDIR"].includes(error.code) ? 1 : 2);
  const title = token ? error.message.replaceAll(token, "[redacted]") : error.message;
  if (json) print({ error: { code: exit === 1 ? "usage" : "cli_error", title } });
  console.error("muse-board: " + title);
  process.exitCode = exit;
}
