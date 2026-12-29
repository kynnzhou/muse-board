import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, tools } from "../cli/mcp.mjs";

const cli = fileURLToPath(new URL("../cli/muse-board.mjs", import.meta.url));
const key = "test-key-local-only";
const task = { id: "internal", code: "V-3", status: "done", result: { content: "完成" } };

async function fixture(t, respond) {
  const cwd = mkdtempSync(join(tmpdir(), "board-cli-"));
  const config = join(cwd, "config.json");
  const calls = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/mcp");
    assert.equal(req.method, "POST");
    assert.equal(req.headers["mcp-protocol-version"], "2025-06-18");
    assert.equal(req.headers.authorization, "Bearer " + key);
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) body += part;
    const { id, jsonrpc, method, params } = JSON.parse(body);
    assert.equal(jsonrpc, "2.0");
    assert.equal(method, "tools/call");
    assert.ok(id);
    calls.push([params.name, params.arguments]);
    const value = respond(params.name, params.arguments, res, id);
    if (res.writableEnded || value === undefined) return;
    const result = calls.length % 2
      ? { content: [{ type: "text", text: JSON.stringify(value) }] }
      : { structuredContent: value };
    res.end(JSON.stringify({ jsonrpc, id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(cwd, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + server.address().port + "/mcp";
  async function run(args, { input = "", saved = false, exit = 0 } = {}) {
    // Never inherit a real endpoint, token or config path from the developer's shell.
    const env = { MUSE_BOARD_CONFIG: config, SystemRoot: process.env.SystemRoot };
    if (!saved) Object.assign(env, { MUSE_BOARD_MCP_URL: url, MUSE_BOARD_MCP_TOKEN: key });
    const child = spawn(process.execPath, [cli, ...args], { cwd, env, timeout: 8000 });
    const stdout = [], stderr = [];
    child.stdout.on("data", b => stdout.push(b));
    child.stderr.on("data", b => stderr.push(b));
    child.stdin.end(input);
    const [code] = await once(child, "close");
    const bytes = Buffer.concat(stdout);
    const err = Buffer.concat(stderr).toString();
    assert.ok(!bytes.includes(key) && !err.includes(key));
    assert.equal(code, exit, args[0] + " " + err);
    return { bytes, out: bytes.toString(), err };
  }
  return { calls, run, cwd, config, url };
}

test("login checks status, logout only removes the isolated config", async t => {
  const { run, config, url, calls } = await fixture(t, () => ({ ready: true }));
  const login = await run(["login", "--url", url, "--key", "-", "--json"], { saved: true, input: key + "\n" });
  assert.equal(JSON.parse(login.out).saved, true);
  if (process.platform !== "win32") assert.equal(statSync(config).mode & 0o077, 0);
  const status = await run(["--json", "status"], { saved: true });
  assert.deepEqual(JSON.parse(status.out), { ready: true });
  await run(["logout"], { saved: true });
  assert.equal(existsSync(config), false);
  await run(["status"], { saved: true, exit: 1 });
  assert.deepEqual(calls, [["muse_status", {}], ["muse_status", {}]]);
});

test("employee, account and task commands use the shared MCP argument names", async t => {
  const { run, calls } = await fixture(t, name => name === "employee_set_account" ? { swap: { status: "done" } } : task);
  const cases = [
    [["employees"], "employee_list", {}],
    [["employee", "E"], "employee_get", { employee: "E" }],
    [["sync", "E"], "employee_sync", { employee: "E" }],
    [["files", "E"], "employee_files", { employee: "E" }],
    [["accounts"], "account_list", {}],
    [["swap", "E", "--to", "A"], "employee_set_account", { employee: "E", account: "A", mode: "merge" }],
    [["swap", "E", "--to=A", "--clean"], "employee_set_account", { employee: "E", account: "A", mode: "clean" }],
    [["tasks", "--status", "done", "--limit", "7", "--before", "V-8", "--employee", "E"], "task_list", { status: "done", limit: 7, before: "V-8", employee: "E" }],
    [["task", "V-3"], "task_get", { task: "V-3" }],
    [["cancel", "V-3"], "task_cancel", { task: "V-3" }],
    [["rerun", "V-3"], "task_rerun", { task: "V-3" }],
    [["reply", "V-3", "--", "--ok"], "task_reply", { task: "V-3", message: "--ok" }],
  ];
  for (const [args, name, params] of cases) {
    assert.ok(JSON.parse((await run(["--json", ...args])).out));
    assert.deepEqual(calls.at(-1), [name, params]);
  }
});

test("assign preserves stdin and request ID and waits by public code", async t => {
  const { run, calls } = await fixture(t, name => name === "task_create" ? { ...task, status: "queued" } : task);
  const args = ["assign", "E", "-", "--request-id", "fixed", "--title", "样例"];
  const { out } = await run([...args, "--wait", "--timeout", "9"], { input: "一\n二\r\n" });
  assert.equal(out, "完成\n");
  assert.deepEqual(calls, [
    ["task_create", { employee: "E", prompt: "一\n二", request_id: "fixed", title: "样例" }],
    ["task_wait", { task: "V-3", timeout_seconds: 9 }],
  ]);
  assert.equal((await run(["assign", "E", "x"])).out, "V-3\n");
  assert.ok(calls.at(-1)[1].request_id);
});

test("reply --pick fetches current options and rejects stale choices", async t => {
  let current = { ...task, choices: ["A", { label: " B " }] };
  const { run, calls } = await fixture(t, name => name === "task_get" ? current : task);
  await run(["reply", task.code, "--pick=2", "--wait"]);
  assert.deepEqual(calls[1], ["task_reply", { task: task.code, message: " B " }]);
  current = { ...task, result: { choices: [{ options: ["甲", "乙"] }] } };
  await run(["reply", task.code, "--pick", "1"]);
  assert.equal(calls[3][1].message, "甲");
  await run(["reply", task.code, "--pick", "3"], { exit: 1 });
  current.actions = [];
  await run(["reply", task.code, "--pick", "1"], { exit: 1 });
  assert.equal(calls.filter(([name]) => name === "task_reply").length, 2);
});

test("wait stops on failure, local deadline or a stalled transport without cancelling", async t => {
  let state = { ...task, status: "failed" };
  const { run, calls } = await fixture(t, () => state);
  const wait = ["wait", task.code, "--json"];
  const failed = await run(wait, { exit: 3 });
  assert.deepEqual(JSON.parse(failed.out), { task: state, timed_out: false });
  state.status = "running";
  const pending = await run([...wait, "--timeout=0"], { exit: 4 });
  assert.deepEqual(JSON.parse(pending.out), { task: state, timed_out: true });
  state = undefined;
  const stalled = await run([...wait, "--timeout=1"], { exit: 4 });
  assert.equal(JSON.parse(stalled.out).timed_out, true);
  assert.deepEqual(calls.map(([name]) => name), ["task_wait", "task_get", "task_wait"]);
});

test("cat and ZIP streams preserve every byte, exports require explicit replacement", async t => {
  const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 13, 10]);
  const data = bytes.toString("base64");
  const { run, calls, cwd } = await fixture(t, (name, args) => {
    if (name === "employee_file_read") return args.path === "a" ? { file: { base64: data } } : { text: "行" };
    return name === "employee_export" ? { data } : { name: args.name };
  });
  assert.deepEqual((await run(["cat", "E", "a"])).bytes, bytes);
  assert.equal((await run(["cat", "E", "b"])).out, "行");
  assert.deepEqual((await run(["export", "E", "-o", "-", "--snapshot=S"])).bytes, bytes);
  assert.deepEqual(calls.at(-1), ["employee_export", { employee: "E", snapshot_id: "S" }]);
  const args = ["export", "E", "-o", "x.zip"];
  await run(args);
  await run(args, { exit: 1 });
  await run([...args, "--force"]);
  assert.deepEqual(readFileSync(join(cwd, "x.zip")), bytes);
  await run(["import", "x.zip", "--name", "Copy"]);
  assert.deepEqual(calls.at(-1), ["employee_import", { data, name: "Copy" }]);
  await run(["import", "-"], { input: bytes });
  assert.deepEqual(calls.at(-1), ["employee_import", { data }]);
});

test("malformed choices and non-array actions cannot authorize a reply", async t => {
  const current = { id: "V-3", status: "done", result: { choices: [{ options: "malformed" }, { options: [" 一 ", "二"] }] } };
  const { run, calls } = await fixture(t, name => ({ task: name === "task_reply" ? task : current }));
  const waited = await run(["wait", "V-3"]);
  assert.match(waited.err, /1\.  一 /);
  assert.match(waited.err, /reply V-3 --pick/);
  await run(["reply", "V-3", "--pick=1"]);
  assert.deepEqual(calls.at(-1), ["task_reply", { task: "V-3", message: " 一 " }]);
  current.actions = "cannot_reply";
  await run(["reply", "V-3", "--pick=1"], { exit: 1 });
  assert.equal(calls.at(-1)[0], "task_get");
});

test("structured errors and rate limits preserve server exit codes", async t => {
  const { run, calls } = await fixture(t, (name, args, res, id) => {
    if (name === "muse_status") return res.writeHead(429).end();
    const error = { status: 503, code: "unavailable", detail: "Try later " + key };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, structuredContent: { error } } }));
  });
  await run(["status"], { exit: 2 });
  const failure = await run(["assign", "E", "test", "--json"], { exit: 2 });
  assert.match(JSON.parse(failure.out).error.title, /Try later/);
  assert.equal(calls.length, 2);
});

test("signed snapshot downloads reject changed versions and cross-origin destinations", async t => {
  let download_url;
  const { run, url } = await fixture(t, () => ({ download_url }));
  const origin = new URL(url).origin;
  for (const link of [origin + "/v1/employees/e/export?snapshot=current", origin + "/v1/employees/e/export?snapshot=old&snapshot=old",
    origin.replace("http:", "https:") + "/v1/employees/e/export?snapshot=old"]) {
    download_url = link;
    const { out, err } = await run(["export", "E", "--snapshot=old", "-o", "-"], { exit: 2 });
    assert.equal(out, "");
    assert.match(err, /Invalid employee export link/);
  }
});

test("bad input fails before any mutations", async t => {
  const { run, calls } = await fixture(t, () => task);
  for (const args of [
    ["assign", "E", "text", "--wait", "--timeout=-1"], ["reply", "V-3", "both", "--pick=2"],
    ["tasks", "--limit=101"], ["swap", "E", "--to=A", "--clean", "--merge"],
    ["assign", "E", "test", "--request-id=a\nb"], ["assign", "E", "test", "--title", "x".repeat(121)],
    ["status", "--url=https://example.invalid"], ["cancel", "V-3", "--wait"],
  ]) {
    const { out } = await run([...args, "--json"], { exit: 1 });
    assert.ok(JSON.parse(out).error);
  }
  assert.deepEqual(calls, []);
});

test("HTTP, RPC and tool errors never expose the bearer or retry a mutation", async t => {
  const { run, config, calls } = await fixture(t, (name, args, res, id) => {
    if (name === "muse_status") return res.writeHead(401).end(key);
    const error = name === "task_create" ? { error: { code: -32603, message: key } }
      : { result: { isError: true, content: [{ type: "text", text: key }] } };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, ...error }));
  });
  await run(["login", "--json"], { input: key, exit: 1 });
  assert.equal(existsSync(config), false);
  await run(["assign", "E", "test", "--json"], { exit: 2 });
  await run(["rerun", "V-3", "--json"], { exit: 1 });
  assert.equal(calls.length, 3);
});

test("the module passes through 33 named tools and employee_import", async t => {
  const { url, calls } = await fixture(t, name => ({ name }));
  const call = createClient({ url, token: key });
  assert.equal(new Set(tools).size, 34);
  for (const name of tools) assert.deepEqual(await call(name), { name });
  assert.deepEqual(calls.map(([name]) => name), [...tools]);
  await assert.rejects(call("other"), /Unknown/);
});

test("lists accept Board envelopes, swap failure is distinct from a transport error", async t => {
  const { run } = await fixture(t, name => ({
    employee_list: { employees: [{ handle: "test", name: "演示" }] },
    task_list: { tasks: [task], next_before: task.code },
    employee_set_account: { swap: { status: "failed" } },
  })[name]);
  assert.match((await run(["employees"])).out, /test\t演示/);
  const list = await run(["tasks"]);
  assert.match(list.out, /V-3/);
  assert.match(list.err, /--before V-3/);
  await run(["swap", "E", "--to", "A", "--merge"], { exit: 3 });
});

test("help, version and documented interface inventory agree without login", async t => {
  const { run, calls } = await fixture(t, () => ({}));
  const { out } = await run(["-h", "--lang=zh"], { saved: true });
  assert.equal(out.match(/^  [a-z]+ /gm).length, 19);
  assert.match(out, /标准输入/);
  assert.match(out, /assign .*派发/);
  assert.ok(out.includes("--lang en|zh]"));
  const english = await run(["-h", "--lang=en"], { saved: true });
  assert.match(english.out, /^Usage/);
  assert.match(english.out, /assign .*Assign/);
  for (const language of ["vi", "ja"]) {
    assert.equal((await run(["-h", "--lang=" + language], { saved: true })).out, english.out);
  }
  assert.ok(JSON.parse((await run(["--json", "-V"], { saved: true })).out).version);
  const readme = readFileSync(new URL("../cli/README.md", import.meta.url), "utf8");
  const documented = [...readme.matchAll(/^\| .((?:muse|employee|task|account)_\w+). /gm)].map(match => match[1]);
  assert.deepEqual(documented.sort(), [...tools].sort());
  assert.deepEqual(calls, []);
});
