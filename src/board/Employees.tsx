import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowLeftRight,
  Download,
  FileText,
  History,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Upload,
  UsersRound,
  X,
} from "lucide-react";
import { getLanguage, tBackend } from "../i18n";
import { Button } from "./Button";
import {
  libraryStore,
  sections,
  validName,
  type Kind,
  type Library,
} from "./library";
import {
  employees,
  swapPreview,
  homeFiles,
  teamPath,
  profileChanges,
  profilePaths,
  type RemoteOptions,
  type RemotePreview,
  type RemoteStatus,
  transfers,
  importTeam,
  exportTeam,
  zipData,
  zipBlob,
  type Employee,
  type Snapshot,
  type SwapMode,
} from "./employee";
import "./team.css";
import "./employee.css";

type Props = {
  accounts: { uuid: string; alias: string }[];
  dispatch: (employeeId: string, prompt: string, revision: number, autonomous: boolean) => Promise<void>;
};
const text = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const titles = () => ({
  remote: text("远程档案", "Remote profile"),
  create: text("新建员工", "New employee"),
  profile: text("编辑员工", "Edit employee"),
  remove: text("删除员工", "Delete employee"),
  swap: text("本机绑定预览", "Local binding preview"),
  undo: text("撤销本机换绑", "Undo local switch"),
  file: text("编辑档案", "Edit profile file"),
  add: text("新建档案文件", "New profile file"),
  history: text("本机快照", "Local snapshots"),
  team: text("团队资料", "Team files"),
  import: text("导入 ZIP", "Import ZIP"),
  export: text("导出 ZIP", "Export ZIP"),
  dispatch: text("派发任务", "Assign task"),
});
type Modal = { kind: keyof ReturnType<typeof titles>; path?: string };
type Run = (fn: () => Promise<Employee | true | void>, message: string) => void;
const date = (at: number) =>
  new Date(at).toLocaleString(getLanguage(), { hour12: false });
function accountName(accounts: Props["accounts"], id: string | null) {
  if (!id) return text("未绑定", "Unlinked");
  const account = accounts.find((a) => a.uuid === id);
  return (
    (account ? account.alias || "Muse" : text("账号不可用", "Account unavailable")) + " · " + id.slice(-6)
  );
}
const englishLabels: Record<string, string> = {
  身份: "Identity", 风格: "Style", 全局记忆: "Memory", 用户偏好: "User preferences",
  工作规范: "Guidelines", 工具: "Tools", 心跳: "Heartbeat", 主动偏好: "Proactivity",
  岗位档案: "Role", 专业技能: "Skill", 专题记忆: "Topic memory", 经验复盘: "Review",
  保留当前内容: "Keep current", 补入: "Add", 不补入: "Skip", 新增: "Add", 移除: "Remove", 修改: "Update",
};
const label = (zh: string) => text(zh, englishLabels[zh] ?? zh);
const employeeErrors: Record<string, string> = {
  "有未完成的档案迁移，请先重试或撤销": "Retry or undo the unfinished transfer first.",
  "回读校验未通过，请核对档案": "Read-back verification failed. Check the profile.",
  "员工档案已变更，请重新预览": "The profile changed. Refresh and preview again.",
  "请先登录目标 Muse 账号": "Sign in to the target Muse account first.",
  "目标账号已被其他员工绑定": "The target account is linked to another employee.",
  "请先处理相关账号的未完成或待核对任务": "Resolve unfinished tasks and pending reviews on these accounts first.",
  "版本已更新，不能覆盖当前档案": "The version changed. The current profile cannot be overwritten.",
  "没有待处理的迁移": "No transfer pending.",
  "只能撤销最近且未被修改的迁移": "Only the latest unchanged transfer can be undone.",
  "原账号已绑定其他员工": "The original account is linked to another employee.",
  "预览后档案发生变化，请重新核对": "The profile changed after preview. Review it again.",
  "本机有未同步的编辑，请先在员工页预览差异": "Local edits have not synced. Preview changes first.",
  "自动换绑没有可迁移文件或存在同名冲突，请人工核对": "Auto-switch paused. Check for matching file conflicts or an empty transfer.",
  "操作无效或版本已变化，请刷新": "Invalid operation or stale version. Refresh the employee list.",
  "有档案正在同步，请稍后重试": "A profile is syncing. Try again later.",
};
function employeeError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (getLanguage() !== "en") return message;
  if (Object.hasOwn(employeeErrors, message)) return employeeErrors[message];
  return tBackend(message)
    .replace(/^远端文件已变更，请核对 /, "Remote file changed. Check ")
    .replace(/^写入 (.+) 失败: /, "Failed to write $1. ");
}
function binary(e: Employee, path: string) {
  return Object.hasOwn(e.binaryFiles ?? {}, path);
}
function fileText(e: Employee, path: string) {
  return binary(e, path) ? text("二进制资源", "Binary asset") : e.files[path] ?? text("无", "None");
}
function automation(e: Employee) {
  const enabled = e.autoSwap && e.autoTargets?.length;
  return [enabled ? text("自动换绑已开启", "Auto-switch on") : text("自动换绑已关闭", "Auto-switch off"),
    e.syncEnabled ? text("定期同步已开启", "Scheduled sync on") : text("定期同步已关闭", "Scheduled sync off")].join(" · ");
}
async function download(e: Employee, snapshotId?: string) {
  const { data } = await employees.exportZip(e.id, snapshotId);
  const url = URL.createObjectURL(zipBlob(data));
  const a = document.createElement("a");
  a.download = e.handle + (snapshotId ? "-snapshot" : "") + ".zip";
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export function Employees({ accounts, dispatch }: Props) {
  const [list, setList] = useState<Employee[]>([]);
  const [selected, select] = useState("");
  const [query, search] = useState("");
  const [modal, show] = useState<Modal>();
  const [loading, setLoading] = useState(true);
  const [refresh, reload] = useState(0);
  const [error, fail] = useState("");
  const [notice, report] = useState("");
  useEffect(() => {
    let active = true;
    setLoading(true);
    fail("");
    report("");
    employees
      .list()
      .then((rows) => {
        if (active) setList(rows);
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
  }, [refresh]);
  const visible = list.filter((e) =>
    [e.name, "@" + e.handle, accountName(accounts, e.accountId)]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const current = visible.find((e) => e.id === selected) ?? visible[0];
  function open(kind: Modal["kind"], path?: string) {
    show({ kind, path });
    report("");
  }
  function finish(result: Employee | true | void, message: string) {
    if (result === true) {
      setList(list.filter((e) => e.id !== current.id));
      select("");
    } else if (result) {
      setList(
        list.some((e) => e.id === result.id)
          ? list.map((e) => (e.id === result.id ? result : e))
          : [result, ...list],
      );
      search("");
      select(result.id);
    }
    show(undefined);
    report(message);
  }
  return (
    <>
      <main className="mb-main mb-team emp-center">
        <div className="mb-heading">
          <h1>{text("员工中心", "Employees")}</h1>
          <div className="emp-row">
            <Button
              variant="icon"
              aria-label={text("刷新员工", "Refresh employees")}
              disabled={loading}
              onClick={() => reload((n) => n + 1)}
            >
              <RefreshCw />
            </Button>
            <Button disabled={loading} onClick={() => open("import")}>
              <Upload />
              {text("导入 ZIP", "Import ZIP")}
            </Button>
            <Button
              disabled={loading}
              variant="primary"
              onClick={() => open("create")}
            >
              <Plus />
              {text("新建员工", "New employee")}
            </Button>
          </div>
        </div>
        {error && <p role="alert">{error} · {text("请刷新员工列表", "Refresh the employee list")}</p>}
        {notice && (
          <p role="status" className="emp-ok">
            {notice}
          </p>
        )}
        {loading ? (
          <p role="status">{text("正在读取本机员工…", "Loading local employees…")}</p>
        ) : !list.length ? (
          <div className="team-empty">
            <UsersRound />
            <b>{error ? text("无法读取员工", "Could not load employees") : text("还没有员工", "No employees yet")}</b>
            <p>{text("创建独立档案，或从 ZIP 导入。绑定 Muse 账号后即可派发任务。", "Create a profile or import a ZIP. Link a Muse account to assign tasks.")}</p>
          </div>
        ) : (
          <div className="emp-split">
            <div className="emp-index">
              <label className="emp-search">
                <Search />
                <input
                  type="search"
                  aria-label={text("搜索员工", "Search employees")}
                  placeholder={text("姓名、标识或账号", "Name, handle or account")}
                  value={query}
                  onChange={(ev) => {
                    search(ev.target.value);
                    report("");
                  }}
                />
              </label>
              <div className="emp-list">
                {visible.map((e) => (
                  <button
                    type="button"
                    key={e.id}
                    aria-pressed={current === e}
                    onClick={() => {
                      select(e.id);
                      report("");
                    }}
                  >
                    <span className={"mb-art art-" + e.avatar} />
                    <span>
                      <b>{e.name}</b>
                      <small>
                        @{e.handle} · {e.accountId ? text("已绑定", "Linked") : text("未绑定", "Unlinked")}
                      </small>
                    </span>
                  </button>
                ))}
              </div>
            </div>
            {current ? (
              <div className="emp-detail" key={current.id}>
                <div className="emp-row">
                  <span className={"mb-art art-" + current.avatar} />
                  <div className="emp-grow">
                    <h2>{current.name}</h2>
                    <small>
                      @{current.handle} · v{current.revision} ·{" "}
                      {date(current.updatedAt)}
                    </small>
                  </div>
                  <Button
                    variant="icon"
                    aria-label={text("编辑员工", "Edit employee")}
                    onClick={() => open("profile")}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="icon"
                    aria-label={text("删除员工", "Delete employee")}
                    onClick={() => open("remove")}
                  >
                    <Trash2 />
                  </Button>
                  <Button
                    variant="primary"
                    disabled={
                      !accounts.some((a) => a.uuid === current.accountId)
                    }
                    onClick={() => open("dispatch")}
                  >
                    <Send />
                    {text("派发任务", "Assign task")}
                  </Button>
                </div>
                {current.description && <p>{current.description}</p>}
                <div className="emp-row emp-account">
                  <div className="emp-grow">
                    <strong>{accountName(accounts, current.accountId)}</strong>
                    <small>
                      {automation(current)}
                    </small>
                  </div>
                  <Button onClick={() => open("remote")}>
                    <RefreshCw />
                    {titles().remote}
                  </Button>
                  <Button onClick={() => open("swap")}>
                    <ArrowLeftRight />
                    {current.accountId ? text("换绑 / 解绑", "Switch / unlink") : text("绑定账号", "Link account")}
                  </Button>
                  <Button variant="link" onClick={() => open("undo")}>
                    {titles().undo}
                  </Button>
                </div>
                <div className="emp-row">
                  <strong className="emp-grow">
                    {text("本机档案", "Local files")} · {profilePaths(current).length}
                  </strong>
                  <Button onClick={() => open("team")}>
                    <UsersRound />
                    {text("团队资料", "Team files")}
                  </Button>
                  <Button onClick={() => open("history")}>
                    <History />
                    {text("快照", "Snapshots")}
                  </Button>
                  <Button onClick={() => open("export")}>
                    <Download />
                    {text("导出 ZIP", "Export ZIP")}
                  </Button>
                  <Button
                    variant="icon"
                    aria-label={text("新建档案文件", "New profile file")}
                    onClick={() => open("add")}
                  >
                    <Plus />
                  </Button>
                </div>
                <div className="emp-files">
                  {[
                    ...new Set([
                      ...Object.keys(homeFiles),
                      ...profilePaths(current),
                    ]),
                  ].map((path) => {
                    const exists = Object.hasOwn(current.files, path);
                    return (
                      <button
                        type="button"
                        key={path}
                        disabled={binary(current, path)}
                        onClick={() => open("file", path)}
                      >
                        <FileText />
                        <span className="emp-grow">
                          {homeFiles[path] && <b>{label(homeFiles[path])} </b>}
                          {path}
                        </span>
                        <small>
                          {binary(current, path) ? text("二进制 · 只读", "Binary · read only") : exists
                            ? current.files[path].length + text(" 字符", " chars")
                            : text("新建", "Create")}
                        </small>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <p className="emp-detail">{text("未找到匹配的员工。", "No matching employees.")}</p>
            )}
          </div>
        )}
      </main>
      {modal && (
        <EmployeeDialog
          accounts={accounts}
          dispatch={dispatch}
          modal={modal}
          e={current}
          list={list}
          close={() => show(undefined)}
          finish={finish}
        />
      )}
    </>
  );
}

type DialogProps = Props & {
  modal: Modal;
  e: Employee;
  list: Employee[];
  close: () => void;
  finish: (result: Employee | true | void, message: string) => void;
};
function EmployeeDialog({
  accounts,
  dispatch,
  modal,
  e,
  list,
  close,
  finish,
}: DialogProps) {
  const { kind, path } = modal;
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [autonomous, enableFollow] = useState(false);
  const [included, include] = useState<string[]>([]);
  const attachable = kind === "dispatch" ? Object.keys(e.files).filter(path => !path.startsWith("config/")) : [];
  const [file, setFile] = useState<File>();
  const run: Run = async (fn, message) => {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      finish(await fn(), message);
    } catch (err) {
      fail(employeeError(err));
      setBusy(false);
    }
  };
  const fresh = kind === "create" || kind === "import";
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <Dialog.Overlay className="mb-shade" />
      <Dialog.Content
        className="mb-dialog team-dialog emp-dialog"
        onPointerDownOutside={(ev) => ev.preventDefault()}
      >
        <div className="mb-heading">
          <Dialog.Title>{titles()[kind]}</Dialog.Title>
          <Dialog.Close asChild>
            <Button variant="icon" disabled={busy} aria-label={text("关闭员工窗口", "Close employee dialog")}>
              <X />
            </Button>
          </Dialog.Close>
        </div>
        <Dialog.Description>
          {fresh
            ? text("在本机创建独立员工，绑定账号后即可派工。", "Create a local employee and link an account to assign tasks.")
            : e.name + " · @" + e.handle + " · v" + e.revision}
        </Dialog.Description>
        <fieldset disabled={busy}>
          {(kind === "create" || kind === "profile") && (
            <Profile e={fresh ? undefined : e} run={run} accounts={accounts} list={list} />
          )}
          {kind === "remote" && (
            <RemotePanel e={e} list={list} accounts={accounts} run={run} writeError={error} />
          )}
          {kind === "remove" && (
            <>
              <label>
                {text(`输入「${e.name}」确认删除员工及全部本机快照`, `Type “${e.name}” to delete this employee and all local snapshots`)}
                <input
                  value={inputValue}
                  onChange={(ev) => setInputValue(ev.target.value)}
                />
              </label>
              <p className="team-warn">
                {text("此操作无法撤销。团队资料和远端账号会保留。", "This cannot be undone. Team files and remote accounts will be kept.")}
              </p>
              <Button
                disabled={inputValue !== e.name}
                onClick={() =>
                  run(() => employees.remove(e, inputValue), text("员工已删除", "Employee deleted"))
                }
              >
                {text("确认删除", "Confirm deletion")}
              </Button>
            </>
          )}
          {kind === "dispatch" && (
            <>
              <label>
                {text("派发到 ", "Send to ")}{accountName(accounts, e.accountId)} · {text("仅发送下方内容和勾选的档案", "Only the prompt and selected files will be sent")}
                <textarea
                  placeholder={text("输入任务要求", "Enter task instructions")}
                  value={inputValue}
                  onChange={(ev) => setInputValue(ev.target.value)}
                />
              </label>
              <label><input type="checkbox" checked={autonomous} onChange={ev => enableFollow(ev.target.checked)} />
                {text("允许自动继续文字回答（最多 6 轮，审批和选稿仍需手动处理）", "Allow up to 6 automatic text replies. Approvals and selections still require you.")}
              </label>
              {attachable.length > 0 && <details>
                <summary>{text("附加员工档案", "Attach profile files")} ({included.length})</summary>
                {attachable.map(name => <label key={name}>
                  <input type="checkbox" checked={included.includes(name)} onChange={ev => include(ev.target.checked
                    ? [...included, name] : included.filter(p => p !== name))} />{name}
                  {included.includes(name) && <pre>{e.files[name]}</pre>}
                </label>)}
              </details>}
              <Button
                variant="primary"
                disabled={
                  !inputValue.trim() || !accounts.some((a) => a.uuid === e.accountId)
                }
                onClick={() =>
                  run(() => dispatch(e.id, [inputValue.trim(), ...included.map(name => name + "\n" + e.files[name])].join("\n\n"), e.revision, autonomous), text("已提交任务", "Task submitted"))
                }
              >
                {text("确认派发", "Confirm assignment")}
              </Button>
            </>
          )}
          {kind === "undo" && (
            <>
              <p>
                {text("恢复上次换绑前的本机账号绑定和整份档案。换绑后所做的编辑会先保存到快照，不会改动远端账号。", "Restore the previous local link and full profile. Edits are saved to a snapshot first. Remote accounts stay unchanged.")}
              </p>
              <Button
                onClick={() => run(() => employees.undo(e), text("已撤销换绑", "Local switch undone"))}
              >
                {text("确认撤销换绑", "Undo local switch")}
              </Button>
            </>
          )}
          {kind === "import" && (
            <>
              <label>
                {text("员工档案 ZIP", "Employee ZIP")}
                <input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(ev) => setFile(ev.target.files?.[0])}
                />
              </label>
              {file && (
                <p>
                  {file.name} · {file.size.toLocaleString()} {text("字节", "bytes")}
                  {file.size > 70 * 1024 * 1024 ? text(" · 超过 70 MiB 上限", " · Exceeds the 70 MiB limit") : ""}
                </p>
              )}
              <label>
                {text("新姓名（可选）", "New name (optional)")}
                <input
                  value={inputValue}
                  placeholder={text("留空沿用原姓名，重名时自动编号", "Leave blank to keep the name. Duplicates are numbered.")}
                  onChange={(ev) => setInputValue(ev.target.value)}
                />
              </label>
              <p>
                {text("导入为未绑定的新员工，已有档案不会被覆盖。请只使用可信来源的备份。", "Import as a new unlinked employee. Existing profiles stay intact. Only use trusted backups.")}
              </p>
              <Button
                variant="primary"
                disabled={!file?.size || file.size > 70 * 1024 * 1024}
                onClick={() =>
                  file &&
                  run(
                    async () =>
                      employees.importZip(
                        zipData(new Uint8Array(await file.arrayBuffer())),
                        inputValue,
                      ),
                    text("已从 ZIP 新建员工", "Employee imported from ZIP"),
                  )
                }
              >
                {text("确认导入", "Confirm import")}
              </Button>
            </>
          )}
          {kind === "export" && (
            <>
              <p>
                {text(`导出当前本机员工资料和 ${profilePaths(e).length} 份文件。档案可能包含私人信息，请妥善保管。`,
                  `Export this local profile and ${profilePaths(e).length} files. Keep this archive private.`)}
              </p>
              <Button
                variant="primary"
                onClick={() => run(() => download(e), text("已发起 ZIP 下载", "ZIP download started"))}
              >
                {text("下载 ZIP", "Download ZIP")}
              </Button>
            </>
          )}
          {(kind === "file" || kind === "add") && (
            <FileEditor e={e} path={path} run={run} />
          )}
          {(kind === "swap" || kind === "history") && (
            <HistoryPanel
              e={e}
              list={list}
              accounts={accounts}
              swap={kind === "swap"}
              run={run}
            />
          )}
          {kind === "team" && (
            <TeamTransfer e={e} accounts={accounts} run={run} />
          )}
        </fieldset>
        {busy && <p role="status">{text("正在处理…", "Working…")}</p>}
        {error && <p role="alert">{error}</p>}
      </Dialog.Content>
    </Dialog.Root>
  );
}
function Profile({ e, run, accounts, list }: {
  e?: Employee; run: Run; accounts: Props["accounts"]; list: Employee[];
}) {
  const [name, setName] = useState(e?.name ?? "");
  const [handle, setHandle] = useState(e?.handle ?? "");
  const [description, describe] = useState(e?.description ?? "");
  const [avatar, pick] = useState(e?.avatar ?? 0);
  // An old local preference without explicit targets must never grant remote access.
  const [autoSwap, auto] = useState(!!(e?.autoSwap && e.autoTargets?.length));
  const [targets, setTargets] = useState(e?.autoTargets ?? []);
  const [syncEnabled, sync] = useState(e?.syncEnabled ?? false);
  const [swapMode, setMode] = useState<SwapMode>(e?.swapMode ?? "merge");
  const available = accounts.filter(a => !list.some(row => row.accountId === a.uuid));
  const autoTargets = autoSwap ? targets.filter(id => available.some(a => a.uuid === id)) : [];
  const data = {
    name: name.trim(),
    handle: handle.trim().toLowerCase(),
    description: description.trim(),
    avatar,
  };
  return (
    <>
      <div className="emp-row">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <button
            key={i}
            type="button"
            aria-label={text("头像 ", "Avatar ") + (i + 1)}
            aria-pressed={avatar === i}
            onClick={() => pick(i)}
          >
            <span className={"mb-art art-" + i} />
          </button>
        ))}
      </div>
      <div className="team-compare">
        <label>
          {text("姓名", "Name")}
          <input value={name} onChange={(ev) => setName(ev.target.value)} />
        </label>
        <label>
          {text("员工标识", "Handle")}
          <input
            placeholder={text("例如 designer-01", "e.g. designer-01")}
            value={handle}
            onChange={(ev) => setHandle(ev.target.value)}
          />
        </label>
      </div>
      <p>{text("标识用 2 至 40 位英文字母或数字，可用短横线连接。描述最多 280 字。", "Use 2–40 letters or digits, optionally joined by hyphens. Description limit is 280 characters.")}</p>
      <label>
        {text("职责描述", "Responsibilities")}
        <textarea
          rows={3}
          value={description}
          onChange={(ev) => describe(ev.target.value)}
        />
      </label>
      {e && (
        <>
          <label>
            {text("默认手动换绑模式", "Default manual switch mode")}
            <select value={swapMode} onChange={ev => setMode(ev.target.value as SwapMode)}>
              <option value="merge">{text("合并", "Merge")}</option>
              <option value="clean">{text("清理后加载", "Clean and load")}</option>
            </select>
          </label>
          <label className="emp-check">
            <input type="checkbox" checked={syncEnabled} onChange={ev => sync(ev.target.checked)} />
            {text("定期从绑定账号同步档案到本机", "Periodically sync the linked account to this device")}
          </label>
          <label className="emp-check">
            <input type="checkbox" checked={autoSwap} onChange={ev => auto(ev.target.checked)} />
            {text("允许自动换绑（仅合并）", "Allow automatic switching (merge only)")}
          </label>
          <p className="team-warn">
            {text("登录失效或额度用尽时，自动换绑会将档案写入已授权的空闲账号，可能向该账号公开私人资料。同名冲突需人工核对。关闭并保存将清除授权。",
              "If login expires or quota runs out, auto-switching may expose private files to authorized idle accounts. Conflicts require review. Turn it off and save to revoke access.")}
          </p>
          {autoSwap && (
            <div className="emp-targets">
              <strong>{text("允许写入的未绑定账号", "Unlinked accounts allowed to receive files")}</strong>
              {available.map(({ uuid }) => (
                <label className="emp-check" key={uuid}>
                  <input type="checkbox" checked={targets.includes(uuid)} onChange={ev => setTargets(
                    ev.target.checked ? [...targets, uuid] : targets.filter(id => id !== uuid),
                  )} />
                  {accountName(accounts, uuid)}
                </label>
              ))}
              {!autoTargets.length && <p role="alert">{available.length
                ? text("请至少授权一个目标账号。", "Authorize at least one target account.")
                : text("暂无未绑定账号，请关闭自动换绑。", "No unlinked accounts. Turn off auto-switching.")}</p>}
            </div>
          )}
        </>
      )}
      <Button
        variant="primary"
        disabled={!data.name || !data.handle || (autoSwap && !autoTargets.length)}
        onClick={() =>
          run(
            () =>
              e
                ? employees.update(e, { ...data, autoSwap, autoTargets, syncEnabled, swapMode })
                : employees.create(data),
            e ? text("员工资料已保存", "Employee saved") : text("员工已创建", "Employee created"),
          )
        }
      >
        {e ? text("保存资料", "Save profile") : text("创建员工", "Create employee")}
      </Button>
    </>
  );
}

function FileEditor({
  e,
  path,
  run,
}: {
  e: Employee;
  path?: string;
  run: Run;
}) {
  const [kind, change] = useState<Kind>("memory");
  const [name, rename] = useState("");
  const [body, edit] = useState(path ? (e.files[path] ?? "") : "");
  const [comparing, setComparing] = useState(false);
  const [base, setBase] = useState(e);
  const [problem, fail] = useState("");
  const [removing, remove] = useState(false);
  const target =
    path ?? (validName(name.trim()) ? teamPath(kind, name.trim()) : "");
  const exists = Object.hasOwn(base.files, target);
  const blocked = !target || binary(base, target) || (!path && exists) || target.startsWith("config/");
  async function compare() {
    setComparing(true);
    fail("");
    try {
      const current = (await employees.list()).find((row) => row.id === e.id);
      if (!current) throw Error(text("员工已删除", "Employee deleted"));
      setBase(current);
      remove(false);
      if (current.revision === base.revision) fail(text("当前已是最新版本。", "Already up to date."));
    } catch (err) {
      fail(tBackend(String(err)));
    } finally {
      setComparing(false);
    }
  }
  function save() {
    const files = { ...base.files };
    if (removing) delete files[target];
    else files[target] = body;
    run(
      () => employees.update(base, { files }),
      removing ? text("文件已移除，原档案已备份", "File removed and previous profile backed up") : text("已保存文件并备份原档案", "File saved and previous profile backed up"),
    );
  }
  return (
    <>
      {!path && (
        <div className="team-compare">
          <label>
            {text("文件分类", "Category")}
            <select
              value={kind}
              onChange={(ev) => change(ev.target.value as Kind)}
            >
              {Object.entries(sections).map(([k, v]) => (
                <option key={k} value={k}>
                  {label(v)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {text("文件名", "File name")}
            <input
              placeholder={text("不含扩展名", "Without extension")}
              value={name}
              onChange={(ev) => rename(ev.target.value)}
            />
          </label>
        </div>
      )}
      {!path && target && Object.hasOwn(homeFiles, target) && (
        <p className="team-warn">{text("此名称对应主页文件 ", "Home file ")}{target}</p>
      )}
      {binary(base, target) && <p role="alert">{text("二进制资源不能用文本覆盖。", "Text cannot replace a binary asset.")}</p>}
      {!path && exists && (
        <p role="alert">{text("该文件已存在，请从档案列表打开编辑。", "This file exists. Open it from the file list to edit it.")}</p>
      )}
      <label>
        {target || text("名称以文字或数字开头，可用短横线、下划线，最多 80 字", "Start with a letter or digit. Hyphens and underscores allowed, up to 80 characters.")}
        <textarea
          spellCheck={false}
          readOnly={removing || binary(base, target) || target.startsWith("config/")}
          value={body}
          onChange={(ev) => edit(ev.target.value)}
        />
      </label>
      {base.revision !== e.revision && (
        <div>
          <p className="team-warn">
            {base.name} · v{base.revision} · {text("请对照下方最新内容修改上方草稿，再确认保存。", "Compare the latest content below with your draft before saving.")}
          </p>
          <pre>{base.files[target] ?? text("该文件不存在", "File does not exist")}</pre>
        </div>
      )}
      {problem && <p role="status">{problem}</p>}
      {target.startsWith("config/") ? (
        <p>{text("设置文件仅供备份。", "Settings are for backup only.")}</p>
      ) : (
        <>
          <p>
            {text("保存前自动备份整份本机档案，保留最近 30 份快照。遇到版本冲突时可核对最新版，草稿会保留。",
              "We keep the last 30 local snapshots. If versions conflict, check the latest version without losing your draft.")}
          </p>
          {removing && (
            <p className="team-warn">{text(`确认从本机档案移除 ${target}？`, `Remove ${target} from this local profile?`)}</p>
          )}
          <div className="emp-row">
            <Button disabled={comparing} onClick={compare}>
              {text("核对最新版", "Check latest version")}
            </Button>
            {path && exists && (
              <Button onClick={() => remove(!removing)}>
                {removing ? text("取消移除", "Cancel removal") : text("移除文件", "Remove file")}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={
                comparing ||
                blocked ||
                (!removing &&
                  (body === base.files[target] || (!exists && !body)))
              }
              onClick={save}
            >
              {removing
                ? text("确认移除", "Confirm removal")
                : base.revision === e.revision
                  ? text("保存并备份", "Save and back up")
                  : text("确认保存到 v", "Save to v") + base.revision}
            </Button>
          </div>
        </>
      )}
    </>
  );
}

type PanelProps = { e: Employee; accounts: Props["accounts"]; run: Run };
function RemotePanel({ e, accounts, list, run, writeError }: PanelProps & { list: Employee[]; writeError: string }) {
  const [status, setStatus] = useState<RemoteStatus>();
  const [error, fail] = useState("");
  const [refresh, reload] = useState(0);
  const linked = accounts.some(a => a.uuid === e.accountId);
  const [operation, choose] = useState<RemoteOptions["operation"]>(linked ? "pull" : "swap");
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState<SwapMode>(e.swapMode ?? "merge");
  useEffect(() => {
    let active = true;
    employees.remoteStatus(e).then(result => {
      if (active) setStatus(result);
    }).catch(err => {
      if (active) fail(employeeError(err));
    });
    return () => { active = false; };
  }, [e, refresh]);

  function refreshStatus() {
    setStatus(undefined);
    fail("");
    reload(n => n + 1);
  }
  // A failed write may have changed the target. Discard its token and recheck both recovery options.
  const write: Run = (fn, message) => run(async () => {
    try {
      return await fn();
    } catch (err) {
      refreshStatus();
      throw err;
    }
  }, message);
  if (error) return <>
    <p role="alert">{error}</p>
    <Button onClick={refreshStatus}>{text("重新读取状态", "Reload status")}</Button>
  </>;
  if (!status) return <p role="status">{text("正在读取远程操作状态…", "Checking remote status…")}</p>;

  const swap = operation === "swap";
  const accountId = swap ? target : e.accountId ?? "";
  const used = (id: string) => list.some(row => row.accountId === id);
  const valid = swap ? accounts.some(a => a.uuid === target) && !used(target) : linked;
  const options: RemoteOptions = { operation, accountId, mode: operation === "pull" ? "merge" : mode };
  return (
    <>
      {(status.pending || status.canUndo || status.error || status.automatic) && (
        <div className="emp-recovery">
          <strong>
            {status.pending ? text("远程写入未完成", "Remote write incomplete") : text("上次远程操作", "Last remote operation")}
            {status.accountId && " · " + accountName(accounts, status.accountId)}
          </strong>
          {status.automatic && <p>{text("自动换绑", "Automatic switch")}
            {status.reason === "login" && text(" · 登录失效", " · Login expired")}
            {status.reason === "quota" && text(" · 额度用尽", " · Quota exhausted")}
          </p>}
          {status.error && employeeError(status.error) !== writeError && <p role="alert">{employeeError(status.error)}</p>}
          {status.pending && (
            <Button onClick={() => write(() => employees.remoteRetry(e), text("远程重试已完成", "Remote retry completed"))}>
              {text("重试未完成的写入", "Retry unfinished write")}
            </Button>
          )}
          {status.canUndo && (
            <details>
              <summary>{text("撤销远程写入", "Undo remote write")}</summary>
              <p className="team-warn">
                {text("撤销会恢复写入前的目标文件、本机档案和绑定。新建的主档案只能清空内容，无法删除。请核对目标后再确认。",
                  "Undo restores affected target files, the local profile and the previous link. New home files can only be emptied, not deleted. Check the target before confirming.")}
              </p>
              <Button onClick={() => write(() => employees.remoteUndo(e), text("远程写入已撤销", "Remote write undone"))}>
                {text("确认撤销远程写入", "Confirm remote undo")}
              </Button>
            </details>
          )}
        </div>
      )}
      {!status.pending && <>
        <label>
          {text("远程操作", "Remote operation")}
          <select value={operation} onChange={ev => choose(ev.target.value as RemoteOptions["operation"])}>
            <option value="pull" disabled={!linked}>{text("拉取到本机", "Pull to device")}</option>
            <option value="push" disabled={!linked}>{text("写回绑定账号", "Push to linked account")}</option>
            <option value="swap">{text("写入并换绑", "Write and switch account")}</option>
          </select>
        </label>
        {swap && (
          <label>
            {text("目标账号", "Target account")}
            <select value={target} onChange={ev => setTarget(ev.target.value)}>
              <option value="">{text("请选择未绑定账号", "Select an unlinked account")}</option>
              {accounts.map(a => (
                <option key={a.uuid} value={a.uuid} disabled={used(a.uuid)}>
                  {accountName(accounts, a.uuid)}{used(a.uuid) && text(" · 已绑定", " · Linked")}
                </option>
              ))}
            </select>
          </label>
        )}
        {operation !== "pull" && (
          <label>
            {text("写入方式", "Write mode")}
            <select value={mode} onChange={ev => setMode(ev.target.value as SwapMode)}>
              <option value="merge">{text("合并 · 保留目标独有文件", "Merge · Keep target-only files")}</option>
              <option value="clean">{text("清理后加载 · 删除目标多余文件", "Clean · Delete extra target files")}</option>
            </select>
          </label>
        )}
        {!linked && !swap && <p role="alert">{text("绑定账号不可用。", "Linked account unavailable.")}</p>}
        {swap && !accounts.some(a => !used(a.uuid)) && <p>{text("暂无未绑定账号。", "No unlinked accounts.")}</p>}
        {valid && <RemoteReview key={JSON.stringify(options)} e={e} accounts={accounts} options={options} run={write} />}
      </>}
    </>
  );
}

// Remount on any selection change so even late previews cannot authorize a different operation.
function RemoteReview({ e, accounts, options, run }: PanelProps & { options: RemoteOptions }) {
  const [preview, setPreview] = useState<RemotePreview>();
  const [loading, setLoading] = useState(false);
  const [error, fail] = useState("");
  async function review() {
    fail("");
    setLoading(true);
    setPreview(undefined);
    try {
      setPreview(await employees.remotePreview(e, options));
    } catch (err) {
      fail(employeeError(err));
    } finally {
      setLoading(false);
    }
  }
  const { operation, accountId } = options;
  const local = text("本机档案", "Local profile");
  const account = accountName(accounts, accountId);
  const verbs = { add: text("新增", "Add"), update: text("修改", "Update"), delete: text("删除", "Delete") };
  const confirm = { pull: text("确认拉取", "Confirm pull"), push: text("确认写回", "Confirm push"), swap: text("确认写入并换绑", "Confirm write and switch") };
  const success = { pull: text("已拉取档案", "Profile pulled"), push: text("已写回绑定账号", "Profile pushed"), swap: text("已写入并换绑", "Profile written and account switched") };
  return (
    <>
      <strong>{operation === "pull" ? account + " → " + local : local + " → " + account}</strong>
      <p className="team-warn">
        {operation === "pull"
          ? text("拉取会按预览更新本机档案，可能替换或移除本机文件。", "Pulling may replace or remove local files as shown in the preview.")
          : text("写入可能覆盖目标同名文件，完成后本机档案将与目标一致。设置文件仅备份，原会话、权限及额度留在原账号。",
            "Writing may overwrite matching files. The local profile will then match the target. Settings are backup only. Conversations, permissions and quota stay on the original account.")}
        {options.mode === "clean" && text(" 清理模式会删除预览中标记删除的目标文件。", " Clean mode deletes target files marked for deletion.")}
      </p>
      <Button disabled={loading} onClick={review}>
        {loading ? text("正在读取…", "Reading…") : text("预览差异", "Preview changes")}
      </Button>
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <strong role="status">{preview.changes.length
          ? text("文件变更", "File changes") + " · " + preview.changes.length
          : text("文件无变化", "No file changes")}</strong>
        {!!preview.changes.length && (
          <ul className="emp-changes">
            {preview.changes.map(({ kind, path }) => (
              <li key={path}><b className={kind === "delete" ? "team-warn" : ""}>{verbs[kind]}</b>{path}</li>
            ))}
          </ul>
        )}
        {operation === "swap" && <p>{text("核对成功后换绑", "Switch after verification")} · {accountName(accounts, e.accountId)} → {account}</p>}
        <Button variant="primary" disabled={!preview.token}
          onClick={() => run(() => employees.remoteApply(e, options, preview.token), success[operation])}>
          {confirm[operation]}
        </Button>
      </>}
    </>
  );
}

function HistoryPanel({
  e,
  list,
  accounts,
  swap,
  run,
}: PanelProps & { list: Employee[]; swap: boolean }) {
  const [history, setHistory] = useState<Snapshot[]>();
  const [error, fail] = useState("");
  const [index, pick] = useState(0);
  const [target, choose] = useState(e.accountId ?? "");
  const [mode, setMode] = useState<SwapMode>(e.swapMode ?? "merge");
  useEffect(() => {
    let active = true;
    employees
      .snapshots(e.id)
      .then((rows) => {
        if (active) setHistory(rows);
      })
      .catch((err) => {
        if (active) fail(tBackend(String(err)));
      });
    return () => {
      active = false;
    };
  }, [e.id]);
  if (error) return <p role="alert">{error}</p>;
  if (!history) return <p role="status">{text("正在读取快照…", "Loading snapshots…")}</p>;
  const account = (id: string | null) => accountName(accounts, id);
  const owner = (id: string) =>
    list.find((row) => row.id !== e.id && row.accountId === id);
  if (swap) {
    const { previous, changes } = swapPreview(
      e,
      history,
      target === e.accountId ? null : target || null,
      mode,
    );
    return (
      <>
        <label>
          {text("目标账号", "Target account")}
          <select value={target} onChange={(ev) => choose(ev.target.value)}>
            <option value="">{e.accountId ? text("解除绑定", "Unlink") : text("请选择账号", "Select account")}</option>
            {e.accountId && !accounts.some((a) => a.uuid === e.accountId) && (
              <option disabled value={e.accountId}>
                {account(e.accountId)}
              </option>
            )}
            {accounts.map((a) => {
              const other = owner(a.uuid);
              return (
                <option
                  key={a.uuid}
                  value={a.uuid}
                  disabled={!!other || a.uuid === e.accountId}
                >
                  {account(a.uuid)}
                  {other
                    ? text(" · 已绑定 ", " · Linked to ") + other.name
                    : a.uuid === e.accountId
                      ? text(" · 当前账号", " · Current account")
                      : ""}
                </option>
              );
            })}
          </select>
        </label>
        {!accounts.length && <p>{text("暂无可绑定的 Muse 账号。", "No Muse accounts available.")}</p>}
        <strong>
          {account(e.accountId)} → {account(target || null)}
        </strong>
        {target && target !== e.accountId && (
          <>
            <label>
              {text("档案处理", "Profile mode")}
              <select
                value={mode}
                onChange={(ev) => setMode(ev.target.value as SwapMode)}
              >
                <option value="merge">
                  {text("合并 · 从此员工在目标账号的上次快照补齐文件", "Merge · Add missing files from the last local snapshot on this account")}
                </option>
                <option value="clean">{text("清理后加载 · 仅使用当前员工档案", "Clean · Use only the current profile")}</option>
              </select>
            </label>
            <p>
              {previous
                ? text("对照本机快照 v", "Local snapshot v") +
                  previous.revision +
                  text("，同名文件保留当前内容，设置文件不补入。", ". Keep matching files and skip settings.")
                : text("此员工在目标账号上没有本机快照，仅保留当前档案。", "No local snapshot for this employee on that account. Keep the current profile.")}
            </p>
            {changes.map((c) => (
              <details key={c.path}>
                <summary>
                  {label(c.action)} · {c.path}
                </summary>
                {(Object.hasOwn(e.files, c.path) || binary(e, c.path)) && (
                  <>
                    <small>{text("当前", "Current")}</small>
                    <pre>{fileText(e, c.path)}</pre>
                  </>
                )}
                <small>{text("目标账号快照", "Target snapshot")}</small>
                <pre>{fileText(previous!, c.path)}</pre>
              </details>
            ))}
          </>
        )}
        <p>
          {text("保留文件", "Files kept")} {profilePaths(e).length} · {text("补入", "Added")} {changes.filter(c => c.action === "补入").length} · {text("仅变更本机绑定和档案，原会话、权限及额度留在原账号，不覆盖远端。",
            "Only the local link and profile change. Conversations, permissions and quota stay with the original account. Remote files stay intact.")}
        </p>
        <Button
          variant="primary"
          disabled={
            (target || null) === e.accountId ||
            (!!target &&
              (!accounts.some((a) => a.uuid === target) || !!owner(target)))
          }
          onClick={() =>
            run(
              () => employees.swap(e, target || null, target ? mode : "merge"),
              target ? text("已更新本机绑定", "Local link updated") : text("已解除绑定", "Account unlinked"),
            )
          }
        >
          {!target && e.accountId
            ? text("确认解绑", "Confirm unlink")
            : e.accountId
              ? text("确认换绑", "Confirm switch")
              : text("确认绑定", "Confirm link")}
        </Button>
      </>
    );
  }
  const snapshot = history[index];
  if (!snapshot)
    return <p>{text("暂无快照。修改资料或换绑前会自动备份，保留最近 30 份。", "No snapshots yet. The last 30 backups before edits and switches are kept.")}</p>;
  const old = snapshot.employee;
  const diff = profileChanges(e, old);
  const other = old.accountId && owner(old.accountId);
  return (
    <>
      <label>
        {text("选择快照（最近 30 份）", "Select snapshot (last 30)")}
        <select value={index} onChange={(ev) => pick(Number(ev.target.value))}>
          {history.map((s, i) => (
            <option key={s.snapshotId} value={i}>
              v{s.employee.revision} · {date(s.createdAt)} ·{" "}
              {account(s.employee.accountId)}
            </option>
          ))}
        </select>
      </label>
      <div className="emp-row">
        <span className={"mb-art art-" + old.avatar} />
        <b>
          {old.name} · @{old.handle}
        </b>
        <small>{automation(old)}</small>
      </div>
      {old.description && <p>{old.description}</p>}
      {old.autoSwap && !!old.autoTargets?.length && <p className="team-warn">
        {text("恢复也会启用自动换绑并授权以下目标账号", "Restoring also enables automatic switching to these accounts")}
        {" · "}{old.autoTargets.map(account).join(", ")}
      </p>}
      <p>
        {account(e.accountId)} → {account(old.accountId)} · {profilePaths(old).length} {text("份文件", "files")} · {diff.length} {text("处变更", "changes")}
      </p>
      <div>
        {diff.map((c) => (
          <details key={c.path}>
            <summary>
              {label(c.action)} · {c.path}
            </summary>
            <small>{text("当前", "Current")}</small>
            <pre>{fileText(e, c.path)}</pre>
            <small>{text("快照", "Snapshots")}</small>
            <pre>{fileText(old, c.path)}</pre>
          </details>
        ))}
      </div>
      <p className="team-warn">
        {text("恢复会先备份当前版本，再替换本机员工信息、账号绑定和文件。不会覆盖远端资料。", "A backup is saved before replacing local employee details, account link and files. Remote files stay unchanged.")}
      </p>
      {other && <p role="alert">{text(`快照账号已被 ${other.name} 绑定。`, `Account already linked to ${other.name}.`)}</p>}
      <div className="emp-row">
        <Button
          onClick={() =>
            run(() => download(e, snapshot.snapshotId), text("已发起快照下载", "Snapshot download started"))
          }
        >
          {text("导出快照 ZIP", "Export snapshot ZIP")}
        </Button>
        <Button
          variant="primary"
          disabled={!!other}
          onClick={() =>
            run(
              () => employees.restore(e, snapshot.snapshotId),
              text("已恢复本机快照", "Local snapshot restored"),
            )
          }
        >
          {text("确认恢复", "Restore")} v{old.revision}
        </Button>
      </div>
    </>
  );
}

function TeamTransfer({ e, accounts, run }: PanelProps) {
  const [uuid, choose] = useState(
    accounts.find((a) => a.uuid === e.accountId)?.uuid ??
      accounts[0]?.uuid ??
      "",
  );
  const [into, direction] = useState(true);
  if (!accounts.length)
    return <p>{text("请先添加 Muse 账号，才能选择该账号的本机团队资料。", "Add a Muse account to access its local team files.")}</p>;
  return (
    <>
      <div className="team-compare">
        <label>
          {text("团队账号", "Team account")}
          <select value={uuid} onChange={(ev) => choose(ev.target.value)}>
            {accounts.map((a) => (
              <option key={a.uuid} value={a.uuid}>
                {accountName(accounts, a.uuid)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {text("传输方向", "Direction")}
          <select
            value={into ? "in" : "out"}
            onChange={(ev) => direction(ev.target.value === "in")}
          >
            <option value="in">{text("团队资料 → 员工档案", "Team files → Employee")}</option>
            <option value="out">{text("员工档案 → 团队资料", "Employee → Team files")}</option>
          </select>
        </label>
      </div>
      {accounts.some((a) => a.uuid === uuid) && (
        <TeamFiles
          key={uuid + ":" + into}
          uuid={uuid}
          into={into}
          e={e}
          run={run}
        />
      )}
    </>
  );
}
function TeamFiles({
  uuid,
  into,
  e,
  run,
}: {
  uuid: string;
  into: boolean;
  e: Employee;
  run: Run;
}) {
  const [lib, setLib] = useState<Library>();
  const [error, fail] = useState("");
  const [paths, select] = useState<string[]>([]);
  useEffect(() => {
    let active = true;
    libraryStore(uuid)
      .then((l) => {
        if (active) setLib(l);
      })
      .catch((err) => {
        if (active) fail(tBackend(String(err)));
      });
    return () => {
      active = false;
    };
  }, [uuid]);
  if (error) return <p role="alert">{error}</p>;
  if (!lib) return <p role="status">{text("正在读取团队资料…", "Loading team files…")}</p>;
  const rows = transfers(e.files, lib, into).filter(r => !binary(e, r.path));
  const chosen = rows.filter((r) => paths.includes(r.path));
  if (!rows.length)
    return (
      <p>
        {into
          ? text("此账号暂无本机团队资料。", "No local team files on this account.")
          : text("没有可导出到团队资料的文件。其他档案可用 ZIP 备份。", "No files available to export to the team. Use ZIP to back up other files.")}
      </p>
    );
  async function apply() {
    if (into)
      return employees.update(e, { files: importTeam(e.files, chosen) });
    if (lib)
      await libraryStore(uuid, {
        from: lib.revision,
        next: exportTeam(lib, chosen, e.handle),
      });
  }
  return (
    <>
      <p>
        {into
          ? text("仅导入所选资料的最新版本，替换同名文件前会备份整份档案。", "Import the latest selected versions. The profile is backed up before replacing matching files.")
          : text("同名变更会在团队资料中追加版本，保留旧版本和派发设置。", "Changes add a team version. Older versions and assignment settings are kept.")}
        {text("仅在本机复制，不会写入远端。", "Files are copied locally only.")}
      </p>
      <div className="team-picks">
        {rows.map((r) => {
          const same = r.before === r.body;
          return (
            <div key={r.path} className="team-pick">
              <input
                type="checkbox"
                aria-label={text("选择 ", "Select ") + r.path}
                disabled={same}
                checked={paths.includes(r.path)}
                onChange={(ev) =>
                  select(
                    ev.target.checked
                      ? [...paths, r.path]
                      : paths.filter((p) => p !== r.path),
                  )
                }
              />
              <details className="emp-grow">
                <summary>
                  {label(sections[r.kind])} · {r.name} {into ? "→" : "←"} {r.path}
                </summary>
                {r.before !== undefined && !same && (
                  <>
                    <small>{text("目标原文", "Destination")}</small>
                    <pre>{r.before}</pre>
                  </>
                )}
                <small>{text("来源内容", "Source")}</small>
                <pre>{r.body}</pre>
              </details>
              <small
                className={r.before !== undefined && !same ? "team-warn" : ""}
              >
                {same
                  ? text("相同", "Identical")
                  : r.before === undefined
                    ? text("新增", "New")
                    : into
                      ? text("替换", "Replace")
                      : text("追加版本", "Add version")}
              </small>
            </div>
          );
        })}
      </div>
      <div className="emp-row">
        <Button
          onClick={() =>
            select(
              rows.filter((r) => r.before === undefined).map((r) => r.path),
            )
          }
        >
          {text("只选新增", "Select new only")}
        </Button>
        <Button disabled={!paths.length} onClick={() => select([])}>
          {text("清空选择", "Clear selection")}
        </Button>
        <Button
          variant="primary"
          disabled={!chosen.length}
          onClick={() =>
            run(apply, into ? text("已导入团队资料", "Team files imported") : text("已保存到团队资料", "Saved to team files"))
          }
        >
          {into ? text("导入员工档案", "Import to employee") : text("导出到团队", "Export to team")} ({chosen.length})
        </Button>
      </div>
    </>
  );
}
