import { boardError, tr } from "./boardMessages";
import { useState, useEffect } from "react";
import { ArrowRight, Download, RefreshCw } from "lucide-react";
import { TeamDirectory } from "./TeamDirectory";
import { Button } from "./Button";
import { busy, type BoardQueue, type Job } from "./queue";
import { latest, findEntry, type Library, type RemoteKind } from "./library";
import {
  parseReply,
  request,
  pathFor,
  type Request,
  type Reply,
} from "./team-sync";

export function TeamSync({
  row,
  kind,
  initial,
  lib,
  queue,
  save,
  persist,
  loading,
}: {
  row: Job;
  kind: RemoteKind;
  initial: string;
  lib: Library;
  queue: BoardQueue;
  persist: (name: string, body: string) => Promise<void>;
  save: (name: string, body: string) => void;
  loading: boolean;
}) {
  const uuid = row.account.uuid;
  const [req, setReq] = useState<Request>(() =>
    request(initial ? "read" : "list", kind, initial),
  );
  const [context, setContext] = useState(() => queue.contextKey(uuid));
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const [previous, setPrevious] = useState<string | null>();
  const doc = findEntry(lib, kind, req.name);
  const body = doc && latest(doc).body;
  const write = req.action === "write";
  const changed = queue.contextKey(uuid) !== context;
  const unavailable =
    row.account.authState !== "authenticated" ||
    busy(row.phase) ||
    !!queue.warning ||
    queue.stopped;
  function prepare(
    action: Request["action"],
    name: string,
    old?: string | null,
  ) {
    try {
      setReq(request(action, kind, name, body, old));
      setSent(false);
      setContext(queue.contextKey(uuid));
      setPrevious(old);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }
  let reply: Reply | undefined,
    status = "";
  if (sent) {
    if (row.phase === "review") status = tr("待审批，请到对应会话核对。");
    else if (busy(row.phase)) status = tr("已加入队列，正在等待 Muse 回复…");
    else if (row.phase !== "done" || row.prompt !== req.prompt)
      status = tr("没有匹配的回复。请在单聊核对结果，避免重复写入。");
    else
      try {
        reply = parseReply(req, row.message?.content ?? "");
      } catch {
        status = tr("回复格式或编号不匹配，未导入。请检查单聊内容。");
      }
  }
  const [directory, setDirectory] = useState<{
    names: string[];
    context: string;
  }>();
  const [browse, setBrowse] = useState(false);
  const names = reply?.names;
  useEffect(() => {
    if (names && !directory) {
      setDirectory({ names, context: queue.contextKey(uuid) });
      setBrowse(true);
    }
  }, [names, directory, queue, uuid]);
  const remote = reply?.body;
  return (
    <div className="team-sync">
      <b>{row.account.alias || "Muse"} {tr("· 当前轻量单聊")}</b>
      {directory && browse ? (
        <TeamDirectory
          names={directory.names}
          context={directory.context}
          kind={kind}
          row={row}
          queue={queue}
          lib={lib}
          loading={loading}
          persist={persist}
          preview={(n) => {
            prepare("read", n);
            setBrowse(false);
          }}
        />
      ) : (
        <>
          {directory && (
            <div>
              <Button
                disabled={loading || (sent && busy(row.phase))}
                onClick={() => {
                  setDirectory({
                    ...directory,
                    context: queue.contextKey(uuid),
                  });
                  setBrowse(true);
                }}
              >
                {tr("返回目录")}
              </Button>
            </div>
          )}
          <p>
            {req.name
              ? pathFor(kind, req.name)
              : tr("只读取目录，选择一份资料后再取正文。")}
          </p>
          {!sent && (
            <>
              {write && (
                <>
                  <p className="team-warn">
                    {tr("将请求 Muse 备份并修改文件。备份与冲突检查由 Muse 执行，软件不能保证远端操作成功。")}
                  </p>
                  <div className="team-compare">
                    <div>
                      {tr("当前回复")}<pre>{previous ?? tr("文件不存在")}</pre>
                    </div>
                    <div>
                      {tr("拟写入 v")}{doc?.versions.length}
                      <pre>{body}</pre>
                    </div>
                  </div>
                </>
              )}
              <p>
                {tr("指令和回复会留在该账号的聊天记录中。请移除敏感内容，仅使用可信资料。")}
              </p>
              <details open={!write}>
                <summary>{tr("完整指令")}</summary>
                <pre>{req.prompt}</pre>
              </details>
              {changed && <p role="alert">{tr("会话已变化，请关闭后重新核对。")}</p>}
              {unavailable && (
                <p role="alert">{tr("请检查登录、任务占用和队列暂停状态。")}</p>
              )}
              <div className="team-actions">
                <Button
                  variant="primary"
                  disabled={changed || unavailable}
                  onClick={() => {
                    if (
                      queue.contextKey(uuid) !== context ||
                      !queue.enqueue({ [uuid]: req.prompt }, false).length
                    )
                      setError("未能加入队列，请稍后再试。");
                    else setSent(true);
                  }}
                >
                  {write
                    ? tr("确认请求写入")
                    : req.action === "verify"
                      ? tr("确认发送回读请求")
                      : tr("确认发送只读请求")}
                  <ArrowRight />
                </Button>
              </div>
            </>
          )}
          {status && <p role="status">{status}</p>}
          {remote !== undefined && (
            <>
              {remote === body ? (
                <p className="team-good">
                  {tr("Muse 回传文本与本机 v{0} 一致。此结果来自会话，未独立检查远端磁盘。", doc?.versions.length ?? "")}
                </p>
              ) : (
                <>
                  <p>
                    {remote === null
                      ? tr("Muse 报告文件不存在。")
                      : body
                        ? tr("远端回复与本机不同，请核对后选择方向。")
                        : tr("请核对回传的正文，保存后可在本机编辑。")}
                  </p>
                  <div className="team-actions">
                    {remote !== null && (
                      <Button
                        variant="primary"
                        disabled={loading}
                        onClick={() => save(req.name, remote)}
                      >
                        <Download />
                        {loading ? tr("正在保存…") : tr("保存到本机")}
                      </Button>
                    )}
                    {body && (
                      <Button
                        disabled={loading}
                        onClick={() => prepare("write", req.name, remote)}
                      >
                        {tr("预览写回")}
                      </Button>
                    )}
                  </div>
                  <div className={body ? "team-compare" : ""}>
                    <div>
                      {tr("Muse 回复")}<pre>{remote ?? tr("无文件")}</pre>
                    </div>
                    {body && (
                      <div>
                        {tr("本机版本")}<pre>{body}</pre>
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
          {reply?.saved && (
            <>
              <p>{tr("Muse 报告已保存，尚未回读。")}</p>
              <Button onClick={() => prepare("verify", req.name)}>
                <RefreshCw />
                {tr("回读核对")}
              </Button>
            </>
          )}
        </>
      )}
      {error && <p role="alert">{boardError(error)}</p>}
    </div>
  );
}
