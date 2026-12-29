import { boardError, boardLocale, tr, type BoardNotice } from "./boardMessages";
import { useEffect, useRef, useState, useMemo } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { invoke } from "@tauri-apps/api/core";
import {
  BookOpen,
  BriefcaseBusiness,
  History,
  Download,
  Plus,
  Upload,
  ArrowLeftRight,
  Pencil,
  UsersRound,
  X,
  ListChecks,
  NotebookPen,
  Trash2,
  RotateCcw,
  ArrowRight,
  Settings2,
} from "lucide-react";
import { Button } from "./Button";
import { lastRead } from "./team-sync";
import { TeamSync } from "./TeamSync";
import {
  append,
  libraryStore,
  findEntry,
  latest,
  sections,
  parseFile,
  isRemote,
  type Library,
  type DispatchRule,
  type Kind,
} from "./library";
import type { BoardQueue, Job } from "./queue";
import "./team.css";

const icons = {
  role: BriefcaseBusiness,
  skill: BookOpen,
  memory: NotebookPen,
  review: ListChecks,
};
const blank = {
  role: "负责范围\n\n交付标准\n\n需要确认的事项\n",
  skill: "",
  memory: "",
  review: "问题与证据\n\n根因\n\n最小改动\n\n验证方法\n",
};
const guide = {
  role: "记录这个岗位负责的任务、能力和交付标准。",
  skill: "导入已有的 Markdown 技能，或从 Muse 读取自建技能目录。",
  memory: "按主题保存长期偏好和工作规范，全局 MEMORY.md 保持独立。",
  review: "记录一次错误的原因和改进办法，将确认过的规则加入技能或记忆。",
};
type Props = {
  queue: BoardQueue;
  rows: Job[];
  selected: string;
  select: (s: string) => void;
  query: string;
  search?: (value: string) => void;
  clear: () => void;
  notify: (s: BoardNotice) => void;
  add: () => void;
};
type Modal =
  | "dispatch"
  | "edit"
  | "new"
  | "copy"
  | "delete"
  | "history"
  | "sync"
  | "index"
  | "import"
  | "apply";
const titles = {
  dispatch: "派发设置",
  edit: "编辑资料",
  new: "新建资料",
  copy: "分配到其他账号",
  delete: "删除本机资料",
  history: "历史版本",
  sync: "核对与写回",
  index: "从 Muse 读取并保存",
  import: "确认导入",
  apply: "将规则加入资料",
};
const date = (n: number) =>
  new Date(n).toLocaleString(boardLocale(), { hour12: false });
function versionReason(reason: string) {
  if (/^恢复自 v\d+$/.test(reason)) return tr("恢复自 v{0}", reason.slice(5));
  if (reason.startsWith("源自复盘 ")) return tr("源自复盘 {0}", reason.slice(5));
  // Preserve free-form notes even when they happen to match another UI label.
  return ["新建", "编辑", "从 Muse 读取", "从上次 Muse 回复保存", "Markdown 导入", "团队分配"].includes(reason)
    ? tr(reason) : reason;
}
const alias = (row: Job) => row.account.alias || "Muse";
function DocumentText({ body }: { body: string }) {
  const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(body)?.[0];
  const text = body.slice(header?.length ?? 0).trimStart();
  // Plain text only, even for imported Markdown with links or HTML.
  return (
    <div className="team-reader">
      {header && (
        <details>
          <summary>{tr("文件信息与许可")}</summary>
          <pre>{header}</pre>
        </details>
      )}
      {text
        .split(/(^#{1,4} .+$)/gm)
        .map((part, i) =>
          i % 2 ? (
            <h3 key={i}>{part.replace(/^#+ /, "")}</h3>
          ) : part.trim() ? (
            <pre key={i}>{part.replace(/^\r?\n/, "").trimEnd()}</pre>
          ) : null,
        )}
    </div>
  );
}
export function Team(props: Props) {
  const { rows, selected, select, clear, add } = props;
  const row = rows.find((r) => r.account.uuid === selected) ?? rows[0];
  return (
    <main className="mb-main mb-team">
      <div className="mb-heading">
        <h1>{tr("团队中心")}</h1>
        {props.search && <label className="lake-local"><input type="search" placeholder={tr("搜索当前资料")} aria-label={tr("搜索当前资料")} value={props.query} onChange={e => props.search?.(e.target.value)}/></label>}
        {row && (
          <label className="team-selector">
            <span className={"mb-art art-" + (rows.indexOf(row) % 6)} />
            <select
              aria-label={tr("选择团队成员")}
              value={row.account.uuid}
              onChange={(e) => {
                clear();
                select(e.target.value);
              }}
            >
              {rows.map((r) => (
                <option value={r.account.uuid} key={r.account.uuid}>
                  {alias(r)} · {r.account.uuid.slice(-6)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {row ? (
        <Member key={row.account.uuid} {...props} row={row} />
      ) : (
        <div className="team-empty">
          <UsersRound />
          <b>{tr("还没有团队成员")}</b>
          <Button onClick={add}>{tr("添加 Muse 账号")}</Button>
        </div>
      )}
    </main>
  );
}
function Member({
  rows,
  row,
  queue,
  notify,
  query,
  clear,
}: Props & { row: Job }) {
  const uuid = row.account.uuid;
  const [kind, tab] = useState<Kind>("skill");
  const recovered = useMemo(
    () =>
      isRemote(kind) && row.phase === "done"
        ? lastRead(kind, row.prompt, row.message?.content ?? "")
        : undefined,
    [kind, row.phase, row.prompt, row.message?.content],
  );
  const [lib, setLib] = useState<Library>();

  const [picked, pick] = useState("");
  const [modal, show] = useState<Modal>();
  const [error, fail] = useState("");
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [reason, setReason] = useState("");
  const [rule, setRule] = useState("");
  const [dispatch, configure] = useState<DispatchRule>({
    mode: "auto",
    keywords: "",
  });
  const [target, setTarget] = useState("");
  const [version, setVersion] = useState(0);
  const [files, setFiles] = useState<{ name: string; body: string }[]>([]);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let active = true;
    libraryStore(uuid)
      .then((l) => {
        if (active) setLib(l);
      })
      .catch(() => {
        if (active) fail("无法打开本机资料库，请检查可用存储空间。");
      });
    return () => {
      active = false;
    };
  }, [uuid]);
  if (!lib) return <p role="status">{boardError(error) || tr("正在读取本机资料…")}</p>;
  const data = lib;
  const docs = data.items.filter(
    (d) =>
      d.kind === kind &&
      (d.name + " " + latest(d).body)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const doc = docs.find((d) => d.name === picked) ?? docs[0];
  const others = rows.filter((r) => r.account.uuid !== uuid);
  const candidates = data.items.filter((d) => isRemote(d.kind));
  const dest = candidates[Number(target)];
  const Icon = icons[kind];
  function open(m: Modal) {
    fail("");
    if (m === "dispatch")
      configure(doc.dispatch ?? { mode: "auto", keywords: "" });
    setName(m === "edit" ? doc.name : "");
    setBody(m === "edit" ? latest(doc).body : tr(blank[kind]));
    setReason("");
    setRule("");
    setTarget(m === "copy" ? (others[0]?.account.uuid ?? "") : "0");
    setVersion(Math.max(0, (doc?.versions.length ?? 0) - 2));
    show(m);
  }
  async function run(fn: () => Promise<void>) {
    if (loading) return;
    setLoading(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(String(e));
    } finally {
      setLoading(false);
    }
  }
  async function storeAndCheck(next: Library) {
    await libraryStore(uuid, { from: data.revision, next });
    const saved = await libraryStore(uuid);
    setLib(saved);
    const first = next.items[0];
    const copy = first && findEntry(saved, first.kind, first.name);
    if (
      saved.revision !== next.revision ||
      (first && (!copy || latest(copy).body !== latest(first).body))
    )
      throw Error("本机资料回读不一致，请重新核对。");
    return saved;
  }
  async function persist(n: string, b: string) {
    setLoading(true);
    try {
      await storeAndCheck(append(data, kind, n, b, "从 Muse 读取"));
      clear();
      pick(n);
    } finally {
      setLoading(false);
    }
  }
  async function commit(next: Library, message: BoardNotice = "已保存本机版本") {
    const saved = await storeAndCheck(next);
    clear();
    show(undefined);
    notify(message);
    if (saved.items[0] && modal !== "delete") {
      tab(saved.items[0].kind);
      pick(saved.items[0].name);
    }
  }
  function put(n: string, b: string, why: string, k = kind) {
    void run(() => commit(append(data, k, n, b, why)));
  }
  async function readFiles(list: File[]) {
    if (!list.length) return;
    open("import");
    setFiles([]);
    await run(async () => {
      if (list.length > 30 || list.some((f) => f.size > 96000))
        throw Error("每批最多 30 个 Markdown 文件，单份不超过 96 KB。");
      const input = await Promise.all(
        list.map(async (f) => parseFile(f.name, await f.text(), kind)),
      );
      if (new Set(input.map((f) => f.name)).size !== input.length)
        throw Error("本批有重名资料，请分别导入。");
      setFiles(input);
    });
  }
  const incoming = files.filter((f) => {
    const old = findEntry(data, kind, f.name);
    return !old || latest(old).body !== f.body;
  });
  const current = doc && latest(doc);
  return (
    <>
      <div className="team-tabs">
        {(Object.keys(sections) as Kind[]).map((k) => {
          const TabIcon = icons[k];
          return (
            <button
              key={k}
              aria-pressed={kind === k}
              onClick={() => {
                tab(k);
                clear();
                pick("");
              }}
            >
              <TabIcon />
              {tr(sections[k])}
              <span>{data.items.filter((d) => d.kind === k).length}</span>
            </button>
          );
        })}
      </div>
      <div className="team-tools">
        <small>
          {tr("本机档案 ·")} {alias(row)}
          {row.account.authState !== "authenticated" ? tr("（未登录）") : ""}
        </small>
        <input
          hidden
          type="file"
          multiple
          accept=".md"
          ref={file}
          aria-label={tr("选择 Markdown 文件")}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void readFiles(files);
          }}
        />
        <Button onClick={() => file.current?.click()}>
          <Upload />
          {tr("导入")}
        </Button>
        {isRemote(kind) && (
          <Button onClick={() => open("index")}>
            <ArrowLeftRight />{tr("从 Muse 读取")}
          </Button>
        )}
        <Button variant="primary" onClick={() => open("new")}>
          <Plus />
          {tr("新建" + sections[kind].slice(2))}
        </Button>
      </div>
      {recovered && !findEntry(data, kind, recovered.name) && !modal && (
        <div className="team-recover">
          <span>{tr("上次读取的「{0}」尚未导入", recovered.name)}</span>
          <Button
            variant="primary"
            disabled={loading}
            onClick={() =>
              put(recovered.name, recovered.body, "从上次 Muse 回复保存")
            }
          >
            <Download />
            {tr("保存到本机")}
          </Button>
        </div>
      )}
      {!doc ? (
        <div className="team-empty">
          <Icon />
          <b>{query ? tr("未找到匹配的资料") : tr("还没有" + sections[kind])}</b>
          <p>{query ? tr("换个关键词，或清空搜索。") : tr(guide[kind])}</p>
          {query ? (
            <Button onClick={clear}>{tr("清空筛选")}</Button>
          ) : (
            <Button onClick={() => open("new")}>
              {tr("新建第一份" + sections[kind])}
              <ArrowRight />
            </Button>
          )}
        </div>
      ) : (
        <div className="team-split">
          <div className="team-index">
            {docs.map((d) => (
              <button
                aria-pressed={d === doc}
                key={d.name}
                onClick={() => pick(d.name)}
              >
                <Icon />
                <span>
                  <b>{d.name}</b>
                  <small>
                    v{d.versions.length} · {versionReason(latest(d).reason)}
                  </small>
                </span>
              </button>
            ))}
          </div>
          <article className="team-doc" key={doc.name}>
            <div className="team-line">
              <div>
                <h2>{doc.name}</h2>
                <small>
                  v{doc.versions.length}　{date(current.at)}
                </small>
              </div>
              <Button
                variant="outline"
                aria-label={tr("导出 Markdown")}
                onClick={() =>
                  void run(async () => {
                    const res = await invoke<{ savedPath: string | null }>(
                      "export_chat_markdown",
                      { filename: doc.name + ".md", content: current.body },
                    );
                    if (!res?.savedPath) throw Error("无法保存文件");
                    notify({ message: "已保存至 {0}", value: res.savedPath });
                  })
                }
              >
                <Download />
                {tr("导出 .md")}
              </Button>
              <Button
                variant="icon"
                aria-label={tr("删除本机资料")}
                onClick={() => open("delete")}
              >
                <Trash2 />
              </Button>
              <Button onClick={() => open("edit")}>
                <Pencil />
                {tr("编辑")}
              </Button>
            </div>
            <DocumentText
              key={doc.name + doc.versions.length}
              body={current.body}
            />
            <div className="team-actions">
              {(kind === "role" || kind === "skill") && (
                <Button onClick={() => open("dispatch")}>
                  <Settings2 />
                  {tr("派发设置")}
                </Button>
              )}
              <Button onClick={() => open("history")}>
                <History />
                {tr("版本记录")}
              </Button>
              {kind === "skill" && (
                <Button disabled={!others.length} onClick={() => open("copy")}>
                  <UsersRound />
                  {tr("分配")}
                </Button>
              )}
              {isRemote(kind) && (
                <Button onClick={() => open("sync")}>
                  <ArrowLeftRight />
                  {tr("核对与写回")}
                </Button>
              )}
              {kind === "review" && (
                <Button onClick={() => open("apply")}>
                  {tr("提炼规则")}
                  <ArrowRight />
                </Button>
              )}
            </div>
          </article>
        </div>
      )}
      {error && !modal && <p role="alert">{boardError(error)}</p>}
      <Dialog.Root
        open={!!modal}
        onOpenChange={(v) => {
          if (!v && !loading) {
            show(undefined);
            fail("");
          }
        }}
      >
        <Dialog.Overlay className="mb-shade" />
        <Dialog.Content
          className="mb-dialog team-dialog"
          onPointerDownOutside={(ev) => ev.preventDefault()}
        >
          <div className="mb-heading">
            <Dialog.Title>{modal && tr(titles[modal])}</Dialog.Title>
            <Dialog.Close asChild>
              <Button
                disabled={loading}
                variant="icon"
                aria-label={tr("关闭资料窗口")}
              >
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <Dialog.Description>
            {alias(row)} · {uuid.slice(-6)} / {tr(sections[kind])}
          </Dialog.Description>
          {modal === "dispatch" && doc && (
            <>
              <label>
                {tr("「{0}」随任务发送的方式", doc.name)}
                <select
                  value={dispatch.mode}
                  onChange={(e) =>
                    configure({
                      ...dispatch,
                      mode: e.target.value as DispatchRule["mode"],
                    })
                  }
                >
                  <option value="auto">{tr("自动匹配")}</option>
                  <option value="always">{tr("每次带上")}</option>
                  <option value="manual">{tr("手动选择")}</option>
                </select>
              </label>
              {kind === "skill" && dispatch.mode === "auto" && (
                <label>
                  {tr("触发词（可选，用逗号分隔）")}
                  <input
                    value={dispatch.keywords}
                    maxLength={240}
                    placeholder={tr("例如 分镜，短视频，拍片")}
                    onChange={(e) =>
                      configure({ ...dispatch, keywords: e.target.value })
                    }
                  />
                  <small>
                    {tr("留空时按名称、标题和简介匹配。填写后仅匹配触发词或完整技能名。")}
                  </small>
                </label>
              )}
              {kind === "role" && (
                <p>
                  {tr("每个任务只选一个岗位。设为「每次带上」会替换原默认岗位。自动匹配时，单岗位自动选中，多岗位按任务里的岗位名匹配。")}
                </p>
              )}
              <p>
                {tr("仅对这个账号的工作台派发有效。核对时可调整，确认后所选正文将进入该账号的轻量单聊。")}
              </p>
              <div className="team-actions">
                <Button
                  variant="primary"
                  disabled={loading}
                  onClick={() =>
                    void run(async () => {
                      await storeAndCheck({
                        revision: data.revision + 1,
                        items: data.items.map((item) => {
                          if (item === doc) return { ...item, dispatch };
                          if (
                            kind === "role" &&
                            dispatch.mode === "always" &&
                            item.kind === "role" &&
                            item.dispatch?.mode === "always"
                          )
                            return {
                              ...item,
                              dispatch: { ...item.dispatch, mode: "auto" },
                            };
                          return item;
                        }),
                      });
                      show(undefined);
                      notify("已保存派发设置");
                    })
                  }
                >
                  {tr("保存设置")}
                </Button>
              </div>
            </>
          )}
          {(modal === "edit" || modal === "new") && (
            <>
              <label>
                {tr("名称")}
                <input
                  disabled={modal === "edit"}
                  maxLength={80}
                  placeholder={tr("例如 视频导演 或 video-director")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                {tr("正文")}
                <textarea
                  rows={10}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={tr(guide[kind])}
                />
              </label>
              <label>
                {tr("修改说明")}
                <input
                  maxLength={120}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder={tr("可选，便于回顾修改原因")}
                />
              </label>
              <div className="team-actions">
                <small>{tr("仅保存到本机")}</small>
                <Button
                  variant="primary"
                  disabled={loading || !name.trim() || !body.trim()}
                  onClick={() => {
                    if (modal === "new" && findEntry(data, kind, name.trim()))
                      return fail("资料已存在，请使用编辑。");
                    put(
                      name.trim(),
                      body,
                      reason.trim() || (modal === "edit" ? "编辑" : "新建"),
                    );
                  }}
                >
                  {tr("保存版本")}
                </Button>
              </div>
            </>
          )}
          {modal === "import" && (
            <>
              <p>{tr("同名资料保留历史版本。请核对来源，不会发送给 Muse。")}</p>
              {files.map((f) => (
                <details key={f.name}>
                  <summary>
                    {f.name} ·{" "}
                    {incoming.includes(f)
                      ? findEntry(data, kind, f.name)
                        ? tr("新版本")
                        : tr("新增")
                      : tr("无变化")}
                  </summary>
                  <pre>{f.body}</pre>
                </details>
              ))}
              <Button
                variant="primary"
                disabled={loading || !incoming.length}
                onClick={() =>
                  void run(() =>
                    commit(
                      incoming.reduce(
                        (l, f) =>
                          append(l, kind, f.name, f.body, "Markdown 导入"),
                        data,
                      ),
                      { message: "已导入 {0} 份资料", value: incoming.length },
                    ),
                  )
                }
              >
                {tr("导入本机 ({0})", incoming.length)}
              </Button>
            </>
          )}
          {modal === "history" && doc && (
            <>
              <label>
                {tr("选择版本")}
                <select
                  value={version}
                  onChange={(e) => setVersion(Number(e.target.value))}
                >
                  {doc.versions
                    .map((v, i) => (
                      <option key={i} value={i}>
                        v{i + 1} · {date(v.at)} · {versionReason(v.reason)}
                      </option>
                    ))
                    .reverse()}
                </select>
              </label>
              <div className="team-compare">
                <div>
                  {tr("选中版本")}<pre>{doc.versions[version].body}</pre>
                </div>
                <div>
                  {tr("当前版本")}<pre>{current.body}</pre>
                </div>
              </div>
              <Button
                disabled={
                  loading || doc.versions[version].body === current.body
                }
                onClick={() =>
                  put(
                    doc.name,
                    doc.versions[version].body,
                    "恢复自 v" + (version + 1),
                  )
                }
              >
                <RotateCcw />
                {tr("恢复为新版本")}
              </Button>
            </>
          )}
          {modal === "copy" && doc && (
            <>
              <label>
                {tr("目标账号")}
                <select
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  {others.map((r) => (
                    <option key={r.account.uuid} value={r.account.uuid}>
                      {alias(r)} · {r.account.uuid.slice(-6)}
                    </option>
                  ))}
                </select>
              </label>
              <p>
                {tr("复制「{0}」到目标账号的本机资料库。同名资料会新增版本，需在目标账号另行确认写回。", doc.name)}
              </p>
              <Button
                disabled={
                  loading || !others.some((r) => r.account.uuid === target)
                }
                onClick={() =>
                  void run(async () => {
                    const other = await libraryStore(target);
                    await libraryStore(target, {
                      from: other.revision,
                      next: append(
                        other,
                        kind,
                        doc.name,
                        current.body,
                        "团队分配",
                      ),
                    });
                    notify("已分配到目标账号的本机档案");
                    show(undefined);
                  })
                }
              >
                {tr("确认分配")}
              </Button>
            </>
          )}
          {modal === "delete" && doc && (
            <>
              <p>
                {tr("将删除「{0}」和本机的 {1} 个版本，无法恢复。Muse 文件不受影响。", doc.name, doc.versions.length)}
              </p>
              <Button
                disabled={loading}
                onClick={() =>
                  void run(() =>
                    commit(
                      {
                        revision: data.revision + 1,
                        items: data.items.filter((d) => d !== doc),
                      },
                      "已删除本机资料",
                    ),
                  )
                }
              >
                {tr("确认删除")}
              </Button>
            </>
          )}
          {modal === "apply" &&
            doc &&
            (dest ? (
              <>
                <label>
                  {tr("加入到")}
                  <select
                    value={target}
                    onChange={(e) => setTarget(e.target.value)}
                  >
                    {candidates.map((d, i) => (
                      <option value={i} key={i}>
                        {tr(sections[d.kind])} · {d.name}
                      </option>
                    ))}
                  </select>
                </label>
                <details>
                  <summary>{tr("查看复盘原文")}</summary>
                  <pre>{current.body}</pre>
                </details>
                <label>
                  {tr("确认要追加的规则")}
                  <textarea
                    value={rule}
                    onChange={(e) => setRule(e.target.value)}
                    placeholder={tr("写出适用场景、改进动作和验收方法")}
                  />
                </label>
                <Button
                  disabled={loading || !rule.trim()}
                  onClick={() =>
                    put(
                      dest.name,
                      latest(dest).body +
                        "\n\n## " + tr("复盘规则") + " · " +
                        doc.name +
                        "\n" +
                        rule.trim(),
                      "源自复盘 " + doc.name + " v" + doc.versions.length,
                      dest.kind,
                    )
                  }
                >
                  {tr("追加为本机新版本")}
                </Button>
              </>
            ) : (
              <p>{tr("请先创建或导入技能、专题记忆，再追加规则。")}</p>
            ))}
          {(modal === "sync" || modal === "index") && isRemote(kind) && (
            <TeamSync
              row={row}
              kind={kind}
              initial={modal === "sync" ? doc.name : ""}
              lib={data}
              queue={queue}
              loading={loading}
              persist={persist}
              save={(n, b) =>
                void run(() =>
                  commit(
                    append(data, kind, n, b, "从 Muse 读取"),
                    { message: "已保存并核对「{0}」", value: n },
                  ),
                )
              }
            />
          )}
          {error && <p role="alert">{boardError(error)}</p>}
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
