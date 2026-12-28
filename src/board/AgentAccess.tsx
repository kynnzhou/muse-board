import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Button } from "./Button";
import "./team.css";
import "./agent-access.css";

const permissions = {
  read: ["只读", "查看允许访问的状态和结果，不能派发任务或修改资料。"],
  generate: ["生成", "包含只读权限，可创建和取消任务，可能消耗账号额度。"],
  staff: [
    "员工管理",
    "包含生成权限，还能修改员工档案和绑定。只授权给可信客户端。",
  ],
};
type Scope = keyof typeof permissions;
type Client = {
  id: string;
  name: string;
  scope: Scope;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
};
type Settings = {
  endpoint: string | null;
  enabled: boolean | null;
  clients: Client[];
  limitPerMinute: number;
};
type Entry = { id: string; operation: string; at: number; success: boolean };
type Modal =
  | { kind: "create" }
  | { kind: "revoke"; client: Client }
  | { kind: "key"; key: string };
const operations: Record<string, string> = {
  access_create: "生成密钥",
  access_revoke: "撤销密钥",
  rate_limit: "超过调用上限",
  redacted: "已隐藏操作名",
};
const time = (at: number) =>
  new Date(at).toLocaleString("zh-CN", { hour12: false });
function access<T>(
  action: "access_list" | "access_create" | "access_revoke" | "access_audit",
  args: object = {},
) {
  return invoke<T>("board_workspace", { action, args });
}
function CopyValue({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("已复制");
    } catch {
      setStatus("请选中文字手动复制");
    }
  }
  return (
    <div className="aa-row">
      <code>{value}</code>
      <Button onClick={copy}>
        {status === "已复制" ? <Check /> : <Copy />}
        {"复制" + label}
      </Button>
      {status && <small role="status">{status}</small>}
    </div>
  );
}

export function AgentAccess() {
  const [settings, setSettings] = useState<Settings>();
  const [audit, setAudit] = useState<Entry[]>([]);
  const [revision, refresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, fail] = useState("");
  const [saving, setSaving] = useState(false);
  const [modal, show] = useState<Modal>();
  const [name, rename] = useState("");
  const [scope, choose] = useState<Scope>("read");
  const [history, viewHistory] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true);
    fail("");
    Promise.all([
      access<Settings>("access_list"),
      access<Entry[]>("access_audit"),
    ])
      .then(([data, entries]) => {
        if (active) {
          setSettings(data);
          setAudit(entries);
        }
      })
      .catch((err) => {
        if (active) fail(String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [revision]);
  function close() {
    if (saving) return;
    if (modal?.kind === "key") refresh((n) => n + 1);
    show(undefined);
    fail("");
  }
  async function submit() {
    if (!modal || saving) return;
    setSaving(true);
    fail("");
    try {
      if (modal.kind === "create") {
        // Keep the plaintext only in this confirmation view, never in the client list or guide.
        const result = await access<{ key: string }>("access_create", {
          name: name.trim(),
          scope,
        });
        show({ kind: "key", key: result.key });
      } else if (modal.kind === "revoke") {
        await access<true>("access_revoke", { id: modal.client.id });
        show(undefined);
        refresh((n) => n + 1);
      }
    } catch (err) {
      fail(String(err));
    } finally {
      setSaving(false);
    }
  }
  const clients = settings?.clients ?? [];
  const labels = new Map(clients.map((c) => [c.id, c.name]));
  return (
    <>
      <main className="mb-main mb-team aa-main">
        <div className="mb-heading">
          <h1>Agent 连接</h1>
          <div className="aa-row">
            <Button
              variant="icon"
              aria-label="刷新连接设置"
              disabled={loading}
              onClick={() => refresh((n) => n + 1)}
            >
              <RefreshCw />
            </Button>
            <Button
              variant="primary"
              disabled={!settings || loading}
              onClick={() => {
                rename("");
                choose("read");
                fail("");
                show({ kind: "create" });
              }}
            >
              <Plus />
              新建密钥
            </Button>
          </div>
        </div>
        {error && !modal && <p role="alert">{error} 请刷新连接设置。</p>}
        {loading && <p role="status">正在读取本机连接设置…</p>}
        {settings && (
          <>
            <div className="aa-guide">
              <div className="aa-row">
                <ShieldCheck />
                <b>本机 MCP</b>
                <small>
                  {settings.enabled === null
                    ? "未读取到端口配置"
                    : settings.enabled
                      ? "设置已启用"
                      : "设置未启用"}
                </small>
              </div>
              {settings.endpoint && (
                <CopyValue
                  key={settings.endpoint}
                  value={settings.endpoint}
                  label="地址"
                />
              )}
              <details open={!settings.enabled || !clients.length}>
                <summary>连接指南</summary>
                <ol>
                  <li>
                    在设置中启用「本地 MCP
                    Server」，确认服务显示运行中，再刷新本页。
                  </li>
                  <li>
                    为每个客户端单独生成密钥。优先选择只读，按需授予生成或员工管理权限。
                  </li>
                  <li>
                    在本机客户端选择 HTTP
                    MCP，填入上方地址。将密钥保存到客户端的 Bearer
                    令牌字段，或设置请求头{" "}
                    <code>Authorization: Bearer &lt;密钥&gt;</code>
                    。不要将密钥写入网址。
                  </li>
                  <li>
                    连接后执行 <code>tools/list</code>
                    ，刷新调用记录。若密钥丢失，撤销旧密钥后重新生成。
                  </li>
                </ol>
              </details>
            </div>
            <div className="team-tabs">
              <button
                type="button"
                aria-pressed={!history}
                onClick={() => viewHistory(false)}
              >
                调用方 <span>{clients.length}</span>
              </button>
              <button
                type="button"
                aria-pressed={history}
                onClick={() => viewHistory(true)}
              >
                调用记录
              </button>
            </div>
            {history ? (
              <>
                <small>
                  最近 100
                  条记录，仅包含调用方、操作、时间和结果。相同调用方在一分钟内的限流事件合并显示。
                </small>
                <div className="aa-table">
                  {!audit.length && <p>暂无调用记录</p>}
                  {audit.map((row, i) => (
                    <div className="aa-event" key={i}>
                      <div>
                        <b>{labels.get(row.id) ?? "未知调用方"}</b>
                        <small>
                          {row.id.slice(-8)} · {time(row.at)}
                        </small>
                      </div>
                      <code>
                        {Object.hasOwn(operations, row.operation)
                          ? operations[row.operation]
                          : row.operation}
                      </code>
                      <span className={row.success ? "aa-ok" : "aa-denied"}>
                        {row.success ? "成功" : "失败"}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <>
                <small>
                  每把密钥在连续 60 秒内最多认证 {settings.limitPerMinute}{" "}
                  次。更换权限时请生成新密钥并撤销旧密钥。
                </small>
                {!clients.length ? (
                  <div className="team-empty">
                    <KeyRound />
                    <b>还没有调用方</b>
                    <p>点击「新建密钥」为第一个客户端授权。</p>
                  </div>
                ) : (
                  <div className="aa-table">
                    {clients.map((c) => (
                      <div key={c.id} className="aa-client">
                        <div>
                          <b>{c.name}</b>
                          <small>
                            {c.id.slice(-8)} · 创建于 {time(c.createdAt)}
                          </small>
                        </div>
                        <span>{permissions[c.scope]?.[0] ?? "未知权限"}</span>
                        <small>
                          {c.revokedAt
                            ? "撤销于 " + time(c.revokedAt)
                            : c.lastUsedAt
                              ? "上次认证 " + time(c.lastUsedAt)
                              : "尚未使用"}
                        </small>
                        {c.revokedAt ? (
                          <small>已撤销</small>
                        ) : (
                          <Button
                            disabled={loading}
                            aria-label={"撤销 " + c.name + " " + c.id.slice(-8)}
                            onClick={() => {
                              fail("");
                              show({ kind: "revoke", client: c });
                            }}
                          >
                            撤销
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </main>
      {modal && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open && modal.kind !== "key") close();
          }}
        >
          <Dialog.Overlay className="mb-shade" />
          <Dialog.Content
            className="mb-dialog team-dialog aa-dialog"
            onPointerDownOutside={(ev) => ev.preventDefault()}
            onEscapeKeyDown={(ev) => {
              if (modal.kind === "key" || saving) ev.preventDefault();
            }}
          >
            <Dialog.Title>
              {modal.kind === "create"
                ? "新建密钥"
                : modal.kind === "key"
                  ? "请保存密钥"
                  : "撤销密钥"}
            </Dialog.Title>
            <Dialog.Description>
              {modal.kind === "create"
                ? "使用容易区分的名称，例如开发机上的编辑器。"
                : modal.kind === "key"
                  ? name.trim() +
                    " · " +
                    permissions[scope][0] +
                    "。密钥仅显示这一次，关闭后无法再次查看。"
                  : "撤销后，此密钥无法再通过认证。其他调用方不受影响。"}
            </Dialog.Description>
            {modal.kind === "create" && (
              <>
                <label>
                  调用方名称
                  <input
                    autoComplete="off"
                    value={name}
                    disabled={saving}
                    onChange={(ev) => rename(ev.target.value)}
                  />
                </label>
                <label>
                  访问权限
                  <select
                    disabled={saving}
                    value={scope}
                    onChange={(ev) => choose(ev.target.value as Scope)}
                  >
                    {Object.entries(permissions).map(([key, [label]]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <p className={scope === "read" ? "" : "team-warn"}>
                  {permissions[scope][1]}
                </p>
              </>
            )}
            {modal.kind === "revoke" && (
              <b>
                {modal.client.name} · {modal.client.id.slice(-8)} ·{" "}
                {permissions[modal.client.scope]?.[0]}
              </b>
            )}
            {modal.kind === "key" && (
              <CopyValue value={modal.key} label="密钥" />
            )}
            {error && <p role="alert">{error}</p>}
            <div className="aa-row">
              {modal.kind === "key" ? (
                <Button variant="primary" onClick={close}>
                  已保存，关闭
                </Button>
              ) : (
                <>
                  <Button disabled={saving} onClick={close}>
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    disabled={
                      saving || (modal.kind === "create" && !name.trim())
                    }
                    onClick={submit}
                  >
                    {modal.kind === "create" ? "生成密钥" : "确认撤销"}
                  </Button>
                </>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Root>
      )}
    </>
  );
}
