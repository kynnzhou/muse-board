import { useCallback, useEffect, useState } from "react";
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
import { getLanguage, tBackend } from "../i18n";
import { AgentSkill } from "./AgentSkill";
import { AgentRemote } from "./AgentRemote";
import "./team.css";
import "./agent-access.css";

const text = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const scopes = () => ({
  read: [text("只读", "Read only"), text("查看允许访问的状态和结果，不能派发任务或修改资料。", "View permitted status and results without sending tasks or editing profiles.")],
  generate: [text("生成", "Generate"), text("包含只读权限，可创建和取消任务，可能消耗账号额度。", "Includes read access. Can create and cancel tasks, which may use account credits.")],
  staff: [
    text("员工管理", "Staff"),
    text("包含生成权限，还能修改员工档案和绑定。只授权给可信客户端。", "Includes generation and editing employee profiles and bindings. Grant only to trusted apps."),
  ],
});
type Scope = keyof ReturnType<typeof scopes>;
type Request = {id: string; name: string; scope: Scope; redirect: string; issuer: string; expiresAt: number; approved: boolean};
type Client = {
  id: string;
  name: string;
  scope: Scope;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  issuer?: string;
  expiresAt?: number;
  refreshUntil?: number;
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
const operations = (): Record<string, string> => ({
  oauth_connect: text("授权应用", "App connected"),
  oauth_refresh: text("刷新授权", "Token refreshed"),
  oauth_revoke: text("撤销授权", "App disconnected"),
  access_create: text("生成密钥", "Create key"),
  access_revoke: text("撤销密钥", "Revoke key"),
  rate_limit: text("超过调用上限", "Rate limited"),
  redacted: text("已隐藏操作名", "Redacted"),
});
const time = (at: number) =>
  new Date(at).toLocaleString(getLanguage(), { hour12: false });
function access<T>(
  action: "access_list" | "access_create" | "access_revoke" | "access_audit" | "access_pending" | "access_decide",
  args: object = {},
) {
  return invoke<T>("board_workspace", { action, args });
}
function CopyValue({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState("");
  useEffect(() => { setStatus(""); }, [value]);
  useEffect(() => {
    if (status !== text("已复制", "Copied")) return;
    const timer = window.setTimeout(() => setStatus(""), 2200);
    return () => clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus(text("已复制", "Copied"));
    } catch {
      setStatus(text("请选中文字手动复制", "Select the text and copy it manually"));
    }
  }
  return (
    <div className="aa-row">
      <code>{value}</code>
      <Button onClick={copy}>
        {status === text("已复制", "Copied") ? <Check /> : <Copy />}
        {text("复制", "Copy ") + label}
      </Button>
      {status && <small role="status">{status}</small>}
    </div>
  );
}

function Consent({ reload }: {reload: () => void}) {
  const [pending, setPending] = useState<Request[]>([]);
  const [pin, setPin] = useState<{id: string; value: string}>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: number;
    async function poll() {
      try {
        const rows = await access<Request[]>("access_pending");
        if (!live) return;
        if (pin && !rows.some(r => r.id === pin.id)) {
          setPin(undefined);
          reload();
        }
        setPending(rows);
        setIssue(false);
      } catch { if (live) setIssue(true); }
      if (live) timer = window.setTimeout(poll, 3000);
    }
    void poll();
    return () => { live = false; window.clearTimeout(timer); };
  }, [pin, reload]);
  async function decide(id: string, allow: boolean) {
    setBusy(true);
    try {
      const result = await access<{pin?: string}>("access_decide", {id, allow});
      if (result.pin) setPin({id, value: result.pin});
      else setPin(previous => previous?.id === id ? undefined : previous);
      if (!allow) setPending(rows => rows.filter(r => r.id !== id));
    } catch {setIssue(true);} finally {setBusy(false);}
  }
  return <section className="aa-guide">
    <b>{text("OAuth 应用授权", "OAuth app authorization")}</b>
    <small>{text("在客户端选择 OAuth 并连接上方地址。仅批准自己发起且编号、权限与回调地址一致的请求。", "Choose OAuth in your client and connect to the address above. Only approve requests you started after checking the ID, scope and callback.")}</small>
    {issue && <small role="alert">{text("无法更新授权请求，请刷新。", "Could not update requests. Refresh and retry.")}</small>}
    {pending.map(r => <article key={r.id} className="aa-request">
      <b>{r.name} · <code>{r.id.slice(0,8)}</code></b>
      <small>{r.issuer} → {r.redirect}</small>
      <span>{scopes()[r.scope][0]} · {scopes()[r.scope][1]}</span>
      <small>{text("申请有效至 ", "Request expires ")}{time(r.expiresAt)}</small>
      <div className="aa-row">
        {pin?.id === r.id ? <strong role="status">{text("在原授权页输入 ", "Enter on the original page ")}<code>{pin.value}</code></strong> :
          <Button disabled={busy} onClick={() => decide(r.id, true)}>{r.approved ? text("重新生成配对码", "Replace code") : text("批准并显示配对码", "Approve and show code")}</Button>}
        <Button disabled={busy} onClick={() => decide(r.id, false)}>{text("拒绝", "Deny")}</Button>
      </div>
    </article>)}
  </section>;
}

export function AgentAccess({ configure }: { configure?: () => void } = {}) {
  const [section, selectSection] = useState(0);
  const tabs = [text("本机", "Local"),text("远程", "Remote"),text("客户端", "Clients"),text("技能", "Skills")];
  const permissions = scopes();
  const events = operations();
  const [settings, setSettings] = useState<Settings>();
  const [audit, setAudit] = useState<Entry[]>([]);
  const [revision, refresh] = useState(0);
  const reload = useCallback(() => refresh(n => n + 1), []);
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
        if (active) fail(tBackend(String(err)));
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
      fail(tBackend(String(err)));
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
          <h1>{text("外部接入", "External access")} </h1>
          <div className="aa-row">
            <Button
              variant="icon"
              aria-label={text("刷新连接设置", "Refresh connections")}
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
              {text("新建密钥", "New key")}
            </Button>
          </div>
        </div>
        {error && !modal && <p role="alert">{error} {text("请刷新连接设置。", "Refresh the connection settings.")}</p>}
        {loading && <p role="status">{text("正在读取本机连接设置…", "Loading connections…")} </p>}
        {settings && (
          <>
            {configure && <div className="team-tabs">{tabs.map((label,i)=><button key={i} aria-pressed={section===i} onClick={()=>selectSection(i)}>{label}</button>)}</div>}
            {(!configure || section === 0) && <div className="aa-guide">
              <div className="aa-row">
                <ShieldCheck />
                <b>{text("本机 MCP", "Local MCP")} </b>
                {configure && <Button onClick={configure}>{text("配置服务", "Configure service")}</Button>}
                <small>
                  {settings.enabled === null
                    ? text("未读取到端口配置", "Port unknown")
                    : settings.enabled
                      ? text("设置已启用", "Enabled")
                      : text("设置未启用", "Disabled")}
                </small>
              </div>
              {settings.endpoint && (
                <CopyValue
                  key={settings.endpoint}
                  value={settings.endpoint}
                  label={text("地址", "endpoint")}
                />
              )}
              <details open={!settings.enabled || !clients.length}>
                <summary>{text("连接指南", "Connection guide")} </summary>
                <ol>
                  <li>{text("在设置中启用本地 MCP Server，确认运行后刷新本页。", "Enable Local MCP Server in Settings. Refresh here once it is running.")}</li>
                  <li>{text("每个客户端使用单独密钥，优先授予只读权限。", "Use one key per client and start with read-only access.")}</li>
                  <li>{text("选择 HTTP MCP。将密钥放在 Bearer 字段，切勿写入网址。", "Choose HTTP MCP. Use the Bearer field and keep keys out of URLs.")} <code>Authorization: Bearer &lt;key&gt;</code></li>
                  <li>{text("连接后执行 tools/list 并检查调用记录。丢失密钥时先撤销再新建。", "Run tools/list and check Activity. Revoke lost keys before replacing them.")}</li>
                </ol>
              </details>
            </div>}
            {configure ? <>
              <div hidden={section !== 0}><Consent reload={reload}/></div>
              <div hidden={section !== 1}><AgentRemote/></div>
              <div hidden={section !== 3}><AgentSkill/></div>
            </> : <><Consent reload={reload}/><AgentRemote/><AgentSkill/></>}
            {(!configure || section === 2) && <><div className="team-tabs">
              <button
                type="button"
                aria-pressed={!history}
                onClick={() => viewHistory(false)}
              >
                {text("调用方 ", "Clients ")} <span>{clients.length}</span>
              </button>
              <button
                type="button"
                aria-pressed={history}
                onClick={() => viewHistory(true)}
              >
                {text("调用记录", "Activity")}
              </button>
            </div>
            {history ? (
              <>
                <small>
                  {text("仅显示最近 100 次操作及结果，每分钟合并同一调用方的限流事件。", "Last 100 events. Rate limits are grouped by client per minute.")}
                </small>
                <div className="aa-table">
                  {!audit.length && <p>{text("暂无调用记录", "No activity yet")} </p>}
                  {audit.map((row, i) => (
                    <div className="aa-event" key={i}>
                      <div>
                        <b>{labels.get(row.id) ?? text("未知调用方", "Unknown client")}</b>
                        <small>
                          {row.id.slice(-8)} · {time(row.at)}
                        </small>
                      </div>
                      <code>
                        {Object.hasOwn(events, row.operation)
                          ? events[row.operation]
                          : row.operation}
                      </code>
                      <span className={row.success ? "aa-ok" : "aa-denied"}>
                        {row.success ? text("成功", "Success") : text("失败", "Failed")}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <>
                <small>
                  {text("每个连接在连续 60 秒内的认证上限为 ", "Authentication limit per connection in 60 seconds is ")}{settings.limitPerMinute}
                </small>
                {!clients.length ? (
                  <div className="team-empty">
                    <KeyRound />
                    <b>{text("还没有调用方", "No clients yet")} </b>
                    <p>{text("点击「新建密钥」为第一个客户端授权。", "Create a key to authorize your first client.")} </p>
                  </div>
                ) : (
                  <div className="aa-table">
                    {clients.map((c) => (
                      <div key={c.id} className="aa-client">
                        <div>
                          <b>{c.name}{c.issuer && " · OAuth"}</b>
                          {c.issuer && <small>{c.issuer} · {text("令牌到期 ", "Token expires ")}{time(c.expiresAt!)} · {text("可刷新至 ", "Renew until ")}{time(c.refreshUntil!)}</small>}
                          <small>
                            {c.id.slice(-8)}{text(" · 创建于 ", " · Created ")} {time(c.createdAt)}
                          </small>
                        </div>
                        <span>{permissions[c.scope]?.[0] ?? text("未知权限", "Unknown scope")}</span>
                        <small>
                          {c.revokedAt
                            ? text("撤销于 ", "Revoked ") + time(c.revokedAt)
                            : c.lastUsedAt
                              ? text("上次认证 ", "Last used ") + time(c.lastUsedAt)
                              : text("尚未使用", "Unused")}
                        </small>
                        {c.revokedAt ? (
                          <small>{text("已撤销", "Revoked")} </small>
                        ) : (
                          <Button
                            disabled={loading}
                            aria-label={text("撤销 ", "Revoke ") + c.name + " " + c.id.slice(-8)}
                            onClick={() => {
                              fail("");
                              show({ kind: "revoke", client: c });
                            }}
                          >
                            {text("撤销", "Revoke")}
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}</>}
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
                ? text("新建密钥", "New key")
                : modal.kind === "key"
                  ? text("请保存密钥", "Save this key")
                  : text("撤销连接", "Revoke access")}
            </Dialog.Title>
            <Dialog.Description>
              {modal.kind === "create"
                ? text("使用容易区分的名称，例如开发机上的编辑器。", "Use a descriptive name, such as your desktop editor.")
                : modal.kind === "key"
                  ? name.trim() +
                    " · " +
                    permissions[scope][0] +
                    text("。密钥仅显示这一次，关闭后无法再次查看。", ". Save this key now. It will only be shown once.")
                  : text("立即停止此调用方的访问和授权刷新，不影响其他连接。", "This client will immediately lose access and cannot renew it. Other clients are unaffected.")}
            </Dialog.Description>
            {modal.kind === "create" && (
              <>
                <label>
                  {text("调用方名称", "Client name")}
                  <input
                    autoComplete="off"
                    value={name}
                    disabled={saving}
                    onChange={(ev) => rename(ev.target.value)}
                  />
                </label>
                <label>
                  {text("访问权限", "Access scope")}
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
              <CopyValue value={modal.key} label={text("密钥", "key")} />
            )}
            {error && <p role="alert">{error}</p>}
            <div className="aa-row">
              {modal.kind === "key" ? (
                <Button variant="primary" onClick={close}>
                  {text("已保存，关闭", "Saved, close")}
                </Button>
              ) : (
                <>
                  <Button disabled={saving} onClick={close}>
                    {text("取消", "Cancel")}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={
                      saving || (modal.kind === "create" && !name.trim())
                    }
                    onClick={submit}
                  >
                    {modal.kind === "create" ? text("生成密钥", "Create key") : text("确认撤销", "Confirm revocation")}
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
