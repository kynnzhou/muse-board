import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const board = fileURLToPath(new URL("../cli/muse-board.mjs", import.meta.url));
const upstream = process.env.MUSE4AI_REFERENCE_CLI;
const key = "mbk_mock_local_only";
const employee = { id: "e1", handle: "editor", name: "编辑" };
const running = { id: "V-1", code: "V-1", status: "running", employee };
const done = { ...running, status: "done", result: { text: "已完成", files: [] } };
const failed = { ...running, status: "failed" };
const bytes = Buffer.from([0, 255, 10, 13, 128]);
const archive = Buffer.from([80, 75, 3, 4, ...bytes]);

// Exercise the actual clients against the same projections. The fixture records the wire
// requests separately: the original CLI uses REST and Board uses MCP plus a signed download.
for (const [name, cli] of [["Board", board], ["Muse4AI", upstream]]) {
  test(name + " CLI wire contract", { skip: !cli && "Set MUSE4AI_REFERENCE_CLI to the local reference CLI" }, async t => {
    const rest = name === "Muse4AI";
    const cwd = mkdtempSync(join(tmpdir(), "workspace-client-"));
    const config = join(cwd, "isolated.json");
    const employeePath = "/v1/employees/editor";
    const calls = [];
    writeFileSync(join(cwd, "demo.zip"), archive);
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const data = raw.length && req.headers["content-type"] !== "application/zip" ? JSON.parse(raw) : {};
      const rpc = req.url === "/mcp";
      const operation = rpc ? data.params.name : req.method + " " + req.url;
      const args = rpc ? data.params.arguments : data;
      calls.push({ operation, args, requestId: req.headers["idempotency-key"] });
      if (operation === "GET /v1/employees/e1/export?snapshot=s%2B1&sig=demo") {
        assert.equal(req.headers.authorization, undefined);
        return res.writeHead(200, { "content-type": "application/zip" }).end(archive);
      }
      assert.equal(req.headers.authorization, "Bearer " + key);
      let value;
      switch (operation) {
        case "muse_status": case "GET /v1/status": value = { ok: true, key: { scope: "staff" } }; break;
        case "employee_list": case "GET /v1/employees": value = { employees: [employee] }; break;
        case "employee_get": case "GET " + employeePath: value = { employee }; break;
        case "employee_files": case "GET " + employeePath + "/files": value = { files: [] }; break;
        case "employee_import": case "POST /v1/employees/import?name=Copy":
          assert.deepEqual(rpc ? Buffer.from(args.data, "base64") : raw, archive);
          value = { employee };
          break;
        case "account_list": case "GET /v1/accounts": value = { accounts: [] }; break;
        case "task_list": case "GET /v1/tasks?limit=1": value = { tasks: [running] }; break;
        case "task_cancel": case "POST /v1/tasks/V-1/cancel": value = { task: { ...running, status: "cancelled" } }; break;
        case "task_reply": case "POST /v1/tasks/V-1/messages":
          assert.equal(args.message, "继续");
          value = { task: done };
          break;
        case "task_rerun": case "POST /v1/tasks/V-1/rerun":
        case "task_create": case "POST /v1/tasks": value = { task: running }; break;
        case "task_wait": case "GET /v1/tasks/V-1/wait?timeout=5": value = { task: done }; break;
        case "task_get": case "GET /v1/tasks/V-1": value = { task: running }; break;
        case "GET /v1/tasks/V-2": value = { task: failed }; break;
        case "employee_sync": case "POST " + employeePath + "/sync":
          value = { employee, changed: true, changed_files: 1, snapshot_id: "s+1", files: 2, files_read: 2 };
          break;
        case "employee_set_account": case "POST " + employeePath + "/account":
          value = { employee, swap: { id: "e1:1", to_account: args.account, status: "done" } };
          break;
        case "employee_file_read": value = { file: { base64: bytes.toString("base64") } }; break;
        case "GET " + employeePath + "/files/memory/a%20b":
          return res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
        case "employee_export":
          value = { employee, files: 2, download_url: origin + "/v1/employees/e1/export?snapshot=s%2B1&sig=demo" };
          break;
        case "GET " + employeePath + "/export?snapshot=s%2B1":
          return res.writeHead(200, { "content-type": "application/zip" }).end(archive);
        default: return res.writeHead(400).end(JSON.stringify({ error: operation }));
      }
      if (operation === "task_get" && args.task === "V-2") value = { task: failed };
      const result = rpc ? { jsonrpc: "2.0", id: data.id, result: { structuredContent: value } } : value;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    t.after(() => {
      server.close();
      server.closeAllConnections();
      rmSync(cwd, { recursive: true, force: true });
    });
    const env = { SystemRoot: process.env.SystemRoot, MUSE4AI_CONFIG: config, MUSE_BOARD_CONFIG: config,
      MUSE4AI_KEY: key, MUSE4AI_URL: origin, MUSE4AI_LANG: "en" };
    async function run(args, exit = 0) {
      const { code, stdout, stderr } = await new Promise(resolveRun => {
        execFile(process.execPath, [resolve(cli), ...args], { cwd, env, timeout: 8000, encoding: "buffer" },
          (error, stdout, stderr) => resolveRun({ code: error?.code ?? 0, stdout, stderr }));
      });
      assert.equal(code, exit, args.join(" ") + " " + stderr);
      assert.ok(!stdout.includes(key) && !stderr.includes(key));
      return stdout;
    }
    const json = async (...args) => JSON.parse(await run([...args, "--json"]));
    const status = await json("status");
    assert.equal((rest ? status.status : status).ok, true);
    assert.deepEqual((await json("employees")).employees, [employee]);
    assert.deepEqual((await json("employee", "editor")).employee, employee);
    assert.deepEqual((await json("accounts")).accounts, []);
    assert.deepEqual((await json("files", "editor")).files, []);
    assert.deepEqual((await json("import", "demo.zip", "--name=Copy")).employee, employee);
    assert.deepEqual((await json("tasks", "--limit=1")).tasks, [running]);
    assert.deepEqual((await json("task", "V-1")).task, running);
    assert.deepEqual((await json("reply", "V-1", "继续")).task, done);
    assert.equal((await json("cancel", "V-1")).task.status, "cancelled");
    assert.deepEqual((await json("rerun", "V-1")).task, running);
    for (let i = 0; i < 2; i++) {
      const result = await run(["assign", "editor", "任务", "--request-id", "fixed", "--json"]);
      assert.deepEqual(JSON.parse(result), { task: running });
      const call = calls.at(-1);
      assert.equal(rest ? call.requestId : call.args.request_id, "fixed");
      assert.equal(call.args.prompt, "任务");
      assert.equal(call.args.employee, "editor");
    }
    assert.deepEqual(JSON.parse(await run(["wait", "V-1", "--timeout=5", "--json"])), { task: done, timed_out: false });
    assert.deepEqual(JSON.parse(await run(["wait", "V-1", "--timeout=0", "--json"], 4)), { task: running, timed_out: true });
    assert.deepEqual(JSON.parse(await run(["wait", "V-2", "--timeout=0", "--json"], 3)), { task: failed, timed_out: false });
    assert.equal(JSON.parse(await run(["sync", "editor", "--json"])).changed_files, 1);
    assert.equal(JSON.parse(await run(["swap", "editor", "--to=A", "--merge", "--json"])).swap.to_account, "A");
    assert.equal(calls.at(-1).args.mode, "merge");
    assert.deepEqual(await run(["cat", "editor", "memory/a b"]), bytes);
    assert.deepEqual(await run(["export", "editor", "--snapshot=s+1", "-o", "-"]), archive);
    if (!rest) assert.equal(calls.at(-2).args.snapshot_id, "s+1");
    const count = calls.length;
    await run(["tasks", "--limit=101"], 1);
    assert.equal(calls.length, count);
    // Only the reference login enforces the upstream key format. Never use a real saved key.
    const fake = "msk_abcdefgh_" + "x".repeat(43);
    assert.equal((await json("login", "--key", fake, "--no-check")).saved, true);
    assert.equal((await json("logout")).removed, true);
  });
}
