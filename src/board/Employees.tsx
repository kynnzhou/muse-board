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
  fileChanges,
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
const titles = {
  create: "新建员工",
  profile: "编辑员工",
  remove: "删除员工",
  swap: "绑定预览",
  undo: "撤销换绑",
  file: "编辑档案",
  add: "新建档案文件",
  history: "本机快照",
  team: "团队资料",
  import: "导入 ZIP",
  export: "导出 ZIP",
  dispatch: "派发任务",
};
type Modal = { kind: keyof typeof titles; path?: string };
type Run = (fn: () => Promise<Employee | true | void>, message: string) => void;
const date = (at: number) =>
  new Date(at).toLocaleString("zh-CN", { hour12: false });
function accountName(accounts: Props["accounts"], id: string | null) {
  if (!id) return "未绑定";
  const account = accounts.find((a) => a.uuid === id);
  return (
    (account ? account.alias || "Muse" : "账号不可用") + " · " + id.slice(-6)
  );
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
        if (active) fail(String(err));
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
          <h1>员工中心</h1>
          <div className="emp-row">
            <Button
              variant="icon"
              aria-label="刷新员工"
              disabled={loading}
              onClick={() => reload((n) => n + 1)}
            >
              <RefreshCw />
            </Button>
            <Button disabled={loading} onClick={() => open("import")}>
              <Upload />
              导入 ZIP
            </Button>
            <Button
              disabled={loading}
              variant="primary"
              onClick={() => open("create")}
            >
              <Plus />
              新建员工
            </Button>
          </div>
        </div>
        {error && <p role="alert">{error} · 请刷新员工列表</p>}
        {notice && (
          <p role="status" className="emp-ok">
            {notice}
          </p>
        )}
        {loading ? (
          <p role="status">正在读取本机员工…</p>
        ) : !list.length ? (
          <div className="team-empty">
            <UsersRound />
            <b>{error ? "无法读取员工" : "还没有员工"}</b>
            <p>创建独立档案，或从 ZIP 导入。绑定 Muse 账号后即可派发任务。</p>
          </div>
        ) : (
          <div className="emp-split">
            <div className="emp-index">
              <label className="emp-search">
                <Search />
                <input
                  type="search"
                  aria-label="搜索员工"
                  placeholder="姓名、标识或账号"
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
                        @{e.handle} · {e.accountId ? "已绑定" : "未绑定"}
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
                    aria-label="编辑员工"
                    onClick={() => open("profile")}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="icon"
                    aria-label="删除员工"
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
                    派发任务
                  </Button>
                </div>
                {current.description && <p>{current.description}</p>}
                <div className="emp-row emp-account">
                  <div className="emp-grow">
                    <strong>{accountName(accounts, current.accountId)}</strong>
                    <small>
                      自动换绑已{current.autoSwap ? "开启" : "关闭"} ·
                      绑定和恢复仅影响本机，不会覆盖远端资料。
                    </small>
                  </div>
                  <Button onClick={() => open("swap")}>
                    <ArrowLeftRight />
                    {current.accountId ? "换绑 / 解绑" : "绑定账号"}
                  </Button>
                  <Button variant="link" onClick={() => open("undo")}>
                    撤销换绑
                  </Button>
                </div>
                <div className="emp-row">
                  <strong className="emp-grow">
                    本机档案 · {Object.keys(current.files).length}
                  </strong>
                  <Button onClick={() => open("team")}>
                    <UsersRound />
                    团队资料
                  </Button>
                  <Button onClick={() => open("history")}>
                    <History />
                    快照
                  </Button>
                  <Button onClick={() => open("export")}>
                    <Download />
                    导出 ZIP
                  </Button>
                  <Button
                    variant="icon"
                    aria-label="新建档案文件"
                    onClick={() => open("add")}
                  >
                    <Plus />
                  </Button>
                </div>
                <div className="emp-files">
                  {[
                    ...new Set([
                      ...Object.keys(homeFiles),
                      ...Object.keys(current.files),
                    ]),
                  ].map((path) => {
                    const exists = Object.hasOwn(current.files, path);
                    return (
                      <button
                        type="button"
                        key={path}
                        onClick={() => open("file", path)}
                      >
                        <FileText />
                        <span className="emp-grow">
                          {homeFiles[path] && <b>{homeFiles[path]} </b>}
                          {path}
                        </span>
                        <small>
                          {exists
                            ? current.files[path].length + " 字符"
                            : "新建"}
                        </small>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <p className="emp-detail">未找到匹配的员工。</p>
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
  const [text, setText] = useState("");
  const [autonomous, enableFollow] = useState(false);
  const [included, include] = useState<string[]>([]);
  const [file, setFile] = useState<File>();
  const run: Run = async (fn, message) => {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      finish(await fn(), message);
    } catch (err) {
      fail(String(err));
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
          <Dialog.Title>{titles[kind]}</Dialog.Title>
          <Dialog.Close asChild>
            <Button variant="icon" disabled={busy} aria-label="关闭员工窗口">
              <X />
            </Button>
          </Dialog.Close>
        </div>
        <Dialog.Description>
          {fresh
            ? "在本机创建独立员工，绑定账号后即可派工。"
            : e.name + " · @" + e.handle + " · v" + e.revision}
        </Dialog.Description>
        <fieldset disabled={busy}>
          {(kind === "create" || kind === "profile") && (
            <Profile e={fresh ? undefined : e} run={run} />
          )}
          {kind === "remove" && (
            <>
              <label>
                输入「{e.name}」确认删除员工及全部本机快照
                <input
                  value={text}
                  onChange={(ev) => setText(ev.target.value)}
                />
              </label>
              <p className="team-warn">
                此操作无法撤销。团队资料和远端账号会保留。
              </p>
              <Button
                disabled={text !== e.name}
                onClick={() =>
                  run(() => employees.remove(e, text), "员工已删除")
                }
              >
                确认删除
              </Button>
            </>
          )}
          {kind === "dispatch" && (
            <>
              <label>
                派发到 {accountName(accounts, e.accountId)}（仅发送下方内容和勾选的档案）
                <textarea
                  placeholder="输入任务要求"
                  value={text}
                  onChange={(ev) => setText(ev.target.value)}
                />
              </label>
              <label><input type="checkbox" checked={autonomous} onChange={ev => enableFollow(ev.target.checked)} />
                允许自动继续文字回答（最多 6 轮，审批和选稿仍需手动处理）
              </label>
              {Object.keys(e.files).length > 0 && <details>
                <summary>附加员工档案（已选 {included.length}）</summary>
                {Object.keys(e.files).map(name => <label key={name}>
                  <input type="checkbox" checked={included.includes(name)} onChange={ev => include(ev.target.checked
                    ? [...included, name] : included.filter(p => p !== name))} />{name}
                  {included.includes(name) && <pre>{e.files[name]}</pre>}
                </label>)}
              </details>}
              <Button
                variant="primary"
                disabled={
                  !text.trim() || !accounts.some((a) => a.uuid === e.accountId)
                }
                onClick={() =>
                  run(() => dispatch(e.id, [text.trim(), ...included.map(name => name + "\n" + e.files[name])].join("\n\n"), e.revision, autonomous), "已提交任务")
                }
              >
                确认派发
              </Button>
            </>
          )}
          {kind === "undo" && (
            <>
              <p>
                恢复上次换绑前的本机账号绑定和整份档案。换绑后所做的编辑会先保存到快照，不会改动远端账号。
              </p>
              <Button
                onClick={() => run(() => employees.undo(e), "已撤销换绑")}
              >
                确认撤销换绑
              </Button>
            </>
          )}
          {kind === "import" && (
            <>
              <label>
                员工档案 ZIP
                <input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(ev) => setFile(ev.target.files?.[0])}
                />
              </label>
              {file && (
                <p>
                  {file.name} · {file.size.toLocaleString()} 字节
                  {file.size > 70 * 1024 * 1024 ? " · 超过 70 MiB 上限" : ""}
                </p>
              )}
              <label>
                新姓名（可选）
                <input
                  value={text}
                  placeholder="留空沿用原姓名，重名时自动编号"
                  onChange={(ev) => setText(ev.target.value)}
                />
              </label>
              <p>
                导入为未绑定的新员工，已有档案不会被覆盖。请只使用可信来源的备份。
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
                        text,
                      ),
                    "已从 ZIP 新建员工",
                  )
                }
              >
                确认导入
              </Button>
            </>
          )}
          {kind === "export" && (
            <>
              <p>
                导出当前本机员工资料和 {Object.keys(e.files).length}{" "}
                份文件。档案可能包含私人信息，请妥善保管。
              </p>
              <Button
                variant="primary"
                onClick={() => run(() => download(e), "已发起 ZIP 下载")}
              >
                下载 ZIP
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
        {busy && <p role="status">正在处理…</p>}
        {error && <p role="alert">{error}</p>}
      </Dialog.Content>
    </Dialog.Root>
  );
}
function Profile({ e, run }: { e?: Employee; run: Run }) {
  const [name, setName] = useState(e?.name ?? "");
  const [handle, setHandle] = useState(e?.handle ?? "");
  const [description, describe] = useState(e?.description ?? "");
  const [avatar, pick] = useState(e?.avatar ?? 0);
  const [autoSwap, auto] = useState(e?.autoSwap ?? false);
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
            aria-label={"头像 " + (i + 1)}
            aria-pressed={avatar === i}
            onClick={() => pick(i)}
          >
            <span className={"mb-art art-" + i} />
          </button>
        ))}
      </div>
      <div className="team-compare">
        <label>
          姓名
          <input value={name} onChange={(ev) => setName(ev.target.value)} />
        </label>
        <label>
          员工标识
          <input
            placeholder="例如 designer-01"
            value={handle}
            onChange={(ev) => setHandle(ev.target.value)}
          />
        </label>
      </div>
      <p>标识用 2 至 40 位英文字母或数字，可用短横线连接。描述最多 280 字。</p>
      <label>
        职责描述
        <textarea
          rows={3}
          value={description}
          onChange={(ev) => describe(ev.target.value)}
        />
      </label>
      {e && (
        <label className="emp-check">
          <input
            type="checkbox"
            checked={autoSwap}
            onChange={(ev) => auto(ev.target.checked)}
          />
          允许自动换绑（本机偏好）
        </label>
      )}
      <Button
        variant="primary"
        disabled={!data.name || !data.handle}
        onClick={() =>
          run(
            () =>
              e
                ? employees.update(e, { ...data, autoSwap })
                : employees.create(data),
            e ? "员工资料已保存" : "员工已创建",
          )
        }
      >
        {e ? "保存资料" : "创建员工"}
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
  const blocked = !target || (!path && exists) || target.startsWith("config/");
  async function compare() {
    setComparing(true);
    fail("");
    try {
      const current = (await employees.list()).find((row) => row.id === e.id);
      if (!current) throw Error("员工已删除");
      setBase(current);
      remove(false);
      if (current.revision === base.revision) fail("当前已是最新版本。");
    } catch (err) {
      fail(String(err));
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
      removing ? "文件已移除，原档案已备份" : "已保存文件并备份原档案",
    );
  }
  return (
    <>
      {!path && (
        <div className="team-compare">
          <label>
            文件分类
            <select
              value={kind}
              onChange={(ev) => change(ev.target.value as Kind)}
            >
              {Object.entries(sections).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            文件名
            <input
              placeholder="不含扩展名"
              value={name}
              onChange={(ev) => rename(ev.target.value)}
            />
          </label>
        </div>
      )}
      {!path && target && Object.hasOwn(homeFiles, target) && (
        <p className="team-warn">此名称对应主页文件 {target}。</p>
      )}
      {!path && exists && (
        <p role="alert">该文件已存在，请从档案列表打开编辑。</p>
      )}
      <label>
        {target || "名称以文字或数字开头，可用短横线、下划线，最多 80 字"}
        <textarea
          spellCheck={false}
          readOnly={removing || target.startsWith("config/")}
          value={body}
          onChange={(ev) => edit(ev.target.value)}
        />
      </label>
      {base.revision !== e.revision && (
        <div>
          <p className="team-warn">
            已读取 {base.name} 的 v{base.revision}
            。请对照下方最新内容修改上方草稿，再确认保存。
          </p>
          <pre>{base.files[target] ?? "该文件不存在"}</pre>
        </div>
      )}
      {problem && <p role="status">{problem}</p>}
      {target.startsWith("config/") ? (
        <p>设置文件仅供备份。</p>
      ) : (
        <>
          <p>
            保存前自动备份整份本机档案，保留最近 30
            份快照。遇到版本冲突时可核对最新版，草稿会保留。
          </p>
          {removing && (
            <p className="team-warn">确认从本机档案移除 {target}？</p>
          )}
          <div className="emp-row">
            <Button disabled={comparing} onClick={compare}>
              核对最新版
            </Button>
            {path && exists && (
              <Button onClick={() => remove(!removing)}>
                {removing ? "取消移除" : "移除文件"}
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
                ? "确认移除"
                : base.revision === e.revision
                  ? "保存并备份"
                  : "确认保存到 v" + base.revision}
            </Button>
          </div>
        </>
      )}
    </>
  );
}

type PanelProps = { e: Employee; accounts: Props["accounts"]; run: Run };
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
  const [mode, setMode] = useState<SwapMode>("merge");
  useEffect(() => {
    let active = true;
    employees
      .snapshots(e.id)
      .then((rows) => {
        if (active) setHistory(rows);
      })
      .catch((err) => {
        if (active) fail(String(err));
      });
    return () => {
      active = false;
    };
  }, [e.id]);
  if (error) return <p role="alert">{error}</p>;
  if (!history) return <p role="status">正在读取快照…</p>;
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
          目标账号
          <select value={target} onChange={(ev) => choose(ev.target.value)}>
            <option value="">{e.accountId ? "解除绑定" : "请选择账号"}</option>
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
                    ? " · 已绑定 " + other.name
                    : a.uuid === e.accountId
                      ? " · 当前账号"
                      : ""}
                </option>
              );
            })}
          </select>
        </label>
        {!accounts.length && <p>暂无可绑定的 Muse 账号。</p>}
        <strong>
          {account(e.accountId)} → {account(target || null)}
        </strong>
        {target && target !== e.accountId && (
          <>
            <label>
              档案处理
              <select
                value={mode}
                onChange={(ev) => setMode(ev.target.value as SwapMode)}
              >
                <option value="merge">
                  合并 · 从此员工在目标账号的上次快照补齐文件
                </option>
                <option value="clean">清理后加载 · 仅使用当前员工档案</option>
              </select>
            </label>
            <p>
              {previous
                ? "对照本机快照 v" +
                  previous.revision +
                  "，同名文件保留当前内容，设置文件不补入。"
                : "此员工在目标账号上没有本机快照，仅保留当前档案。"}
            </p>
            {changes.map((c) => (
              <details key={c.path}>
                <summary>
                  {c.action} · {c.path}
                </summary>
                {Object.hasOwn(e.files, c.path) && (
                  <>
                    <small>当前</small>
                    <pre>{e.files[c.path]}</pre>
                  </>
                )}
                <small>目标账号快照</small>
                <pre>{c.body}</pre>
              </details>
            ))}
          </>
        )}
        <p>
          保留当前 {Object.keys(e.files).length} 份文件，补入{" "}
          {changes.filter((c) => c.action === "补入").length}{" "}
          份。仅变更本机绑定和档案，原会话、权限及额度留在原账号，不覆盖远端。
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
              target ? "已更新本机绑定" : "已解除绑定",
            )
          }
        >
          {!target && e.accountId
            ? "确认解绑"
            : e.accountId
              ? "确认换绑"
              : "确认绑定"}
        </Button>
      </>
    );
  }
  const snapshot = history[index];
  if (!snapshot)
    return <p>暂无快照。修改资料或换绑前会自动备份，保留最近 30 份。</p>;
  const old = snapshot.employee;
  const diff = fileChanges(e.files, old.files);
  const other = old.accountId && owner(old.accountId);
  return (
    <>
      <label>
        选择快照（最近 30 份）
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
        <small>自动换绑已{old.autoSwap ? "开启" : "关闭"}</small>
      </div>
      {old.description && <p>{old.description}</p>}
      <p>
        绑定将从 {account(e.accountId)} 变为 {account(old.accountId)}。恢复后共{" "}
        {Object.keys(old.files).length} 份文件，{diff.length} 处变更。
      </p>
      <div>
        {diff.map((c) => (
          <details key={c.path}>
            <summary>
              {c.action} · {c.path}
            </summary>
            <small>当前</small>
            <pre>{e.files[c.path] ?? "无"}</pre>
            <small>快照</small>
            <pre>{old.files[c.path] ?? "无"}</pre>
          </details>
        ))}
      </div>
      <p className="team-warn">
        恢复会先备份当前版本，再替换本机员工信息、账号绑定和文件。不会覆盖远端资料。
      </p>
      {other && <p role="alert">快照账号已被 {other.name} 绑定。</p>}
      <div className="emp-row">
        <Button
          onClick={() =>
            run(() => download(e, snapshot.snapshotId), "已发起快照下载")
          }
        >
          导出快照 ZIP
        </Button>
        <Button
          variant="primary"
          disabled={!!other}
          onClick={() =>
            run(
              () => employees.restore(e, snapshot.snapshotId),
              "已恢复本机快照",
            )
          }
        >
          确认恢复 v{old.revision}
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
    return <p>请先添加 Muse 账号，才能选择该账号的本机团队资料。</p>;
  return (
    <>
      <div className="team-compare">
        <label>
          团队账号
          <select value={uuid} onChange={(ev) => choose(ev.target.value)}>
            {accounts.map((a) => (
              <option key={a.uuid} value={a.uuid}>
                {accountName(accounts, a.uuid)}
              </option>
            ))}
          </select>
        </label>
        <label>
          传输方向
          <select
            value={into ? "in" : "out"}
            onChange={(ev) => direction(ev.target.value === "in")}
          >
            <option value="in">团队资料 → 员工档案</option>
            <option value="out">员工档案 → 团队资料</option>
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
        if (active) fail(String(err));
      });
    return () => {
      active = false;
    };
  }, [uuid]);
  if (error) return <p role="alert">{error}</p>;
  if (!lib) return <p role="status">正在读取团队资料…</p>;
  const rows = transfers(e.files, lib, into);
  const chosen = rows.filter((r) => paths.includes(r.path));
  if (!rows.length)
    return (
      <p>
        {into
          ? "此账号暂无本机团队资料。"
          : "没有可导出到团队资料的文件。其他档案可用 ZIP 备份。"}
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
          ? "仅导入所选资料的最新版本，替换同名文件前会备份整份档案。"
          : "同名变更会在团队资料中追加版本，保留旧版本和派发设置。"}
        仅在本机复制，不会写入远端。
      </p>
      <div className="team-picks">
        {rows.map((r) => {
          const same = r.before === r.body;
          return (
            <div key={r.path} className="team-pick">
              <input
                type="checkbox"
                aria-label={"选择 " + r.path}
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
                  {sections[r.kind]} · {r.name} {into ? "→" : "←"} {r.path}
                </summary>
                {r.before !== undefined && !same && (
                  <>
                    <small>目标原文</small>
                    <pre>{r.before}</pre>
                  </>
                )}
                <small>来源内容</small>
                <pre>{r.body}</pre>
              </details>
              <small
                className={r.before !== undefined && !same ? "team-warn" : ""}
              >
                {same
                  ? "相同"
                  : r.before === undefined
                    ? "新增"
                    : into
                      ? "替换"
                      : "追加版本"}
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
          只选新增
        </Button>
        <Button disabled={!paths.length} onClick={() => select([])}>
          清空选择
        </Button>
        <Button
          variant="primary"
          disabled={!chosen.length}
          onClick={() =>
            run(apply, into ? "已导入团队资料" : "已保存到团队资料")
          }
        >
          {into ? "导入员工档案" : "导出到团队"} ({chosen.length})
        </Button>
      </div>
    </>
  );
}
