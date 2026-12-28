import { boardError, tr } from "./boardMessages";
import { useEffect, useRef, useState } from "react";
import { FileText, Download, Check } from "lucide-react";
import { Button } from "./Button";
import { busy, type BoardQueue, type Job } from "./queue";
import { request, parseReply, type Request } from "./team-sync";
import { findEntry, latest, type Library, type RemoteKind } from "./library";

type Batch = {
  current: Request;
  remaining: string[];
  total: number;
  saved: number;
  same: number;
};
type Summary = { saved: number; same?: number; stopped?: boolean; file?: string; error?: string };
export function TeamDirectory({
  names,
  row,
  kind,
  queue,
  lib,
  preview,
  persist,
  loading,
  context,
}: {
  names: string[];
  row: Job;
  kind: RemoteKind;
  queue: BoardQueue;
  lib: Library;
  preview: (name: string) => void;
  persist: (name: string, body: string) => Promise<void>;
  loading: boolean;
  context: string;
}) {
  const uuid = row.account.uuid;
  const [selected, select] = useState<string[]>([]);
  const [batch, setBatch] = useState<Batch>();
  const [summary, report] = useState<Summary | "stopping">();
  const mounted = useRef(true);
  const processing = useRef("");
  const approved = useRef(context);
  const stopped = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopped.current = true;
    };
  }, []);
  const unavailable =
    queue.stopped ||
    !!queue.warning ||
    row.account.authState !== "authenticated";
  function finish(result: Summary) {
    setBatch(undefined);
    report(result);
  }
  function send(next: Batch) {
    if (
      queue.contextKey(uuid) !== approved.current ||
      queue.stopped ||
      queue.warning ||
      !queue.enqueue({ [uuid]: next.current.prompt }, false).length
    ) {
      finish({ saved: next.saved, error: "队列或会话已变化，请重新读取目录。" });
      return;
    }
    setBatch(next);
  }
  function start() {
    if (!selected.length || batch || loading) return;
    const [first, ...remaining] = selected;
    stopped.current = false;
    report(undefined);
    send({
      current: request("read", kind, first),
      remaining,
      total: selected.length,
      saved: 0,
      same: 0,
    });
  }
  useEffect(() => {
    if (!batch || busy(row.phase) || processing.current === batch.current.id)
      return;
    const { current, remaining, total } = batch;
    const contextNow = queue.contextKey(uuid);
    processing.current = current.id;
    async function consume() {
      let { saved, same } = batch!;
      try {
        if (row.phase !== "done" || row.prompt !== current.prompt)
          throw Error("未取得本次请求的完整回复");
        const { body } = parseReply(current, row.message?.content ?? "");
        if (!body) throw Error("文件不存在或没有正文");
        const old = findEntry(lib, kind, current.name);
        if (old && latest(old).body === body) same++;
        else {
          await persist(current.name, body);
          saved++;
        }
        if (!mounted.current) return;
        select(remaining);
        approved.current = contextNow;
        if (!remaining.length || stopped.current) {
          finish({ saved, same, stopped: !!remaining.length });
          return;
        }
        send({
          current: request("read", kind, remaining[0]),
          remaining: remaining.slice(1),
          total,
          saved,
          same,
        });
      } catch (e) {
        if (!mounted.current) return;
        if (row.prompt === current.prompt) approved.current = contextNow;
        finish({ saved, file: current.name,
          error: e instanceof SyntaxError ? "回复格式有误，请单独预览。" : String(e) });
      }
    }
    void consume();
  });
  const all = selected.length === names.length;
  if (!names.length) return <p>{tr("没有找到相关文件。")}</p>;
  return (
    <>
      <div className="team-pick-bar">
        <Button
          disabled={!!batch || loading}
          onClick={() => select(all ? [] : names)}
        >
          {all ? tr("取消全选") : tr("全选")}
        </Button>
        <small>
          {tr("已选")} {selected.length} / {names.length}
        </small>
        {batch ? (
          <Button
            disabled={stopped.current}
            onClick={() => {
              stopped.current = true;
              report("stopping");
            }}
          >
            {tr("停止后续读取")}
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={
              !selected.length || loading || unavailable || busy(row.phase)
            }
            onClick={start}
          >
            <Download />
            {tr("读取并保存到本机")}
          </Button>
        )}
      </div>
      <p>
        {tr("勾选后按顺序发送只读请求。正文会留在单聊中，同名变更保留旧版本。点文件名可单独预览。")}
      </p>
      {batch && (
        <p role="status">
          {row.phase === "review"
            ? tr("等待审批")
            : loading
              ? tr("正在保存")
              : tr("正在读取")}{" "}
          {batch.total - batch.remaining.length} / {batch.total} ·{" "}
          {batch.current.name}{tr("。请保持此窗口打开。")}
        </p>
      )}
      {summary && (
        <p className="team-good" role="status">
          {summary === "stopping" ? tr("当前一份处理完后停止") : <>
            {tr(summary.error && !summary.file ? "已保存 {0} 份" : "已保存 {0} 份到本机", summary.saved)}
            {!!summary.same && tr("，{0} 份与本机一致", summary.same)}
            {summary.stopped && tr("，已停止后续读取")}
          </>}
        </p>
      )}
      {summary && summary !== "stopping" && summary.error && <p role="alert">
        {summary.file && summary.file + " " + tr("未保存，后续已停止。")}{boardError(summary.error)}
      </p>}
      {unavailable && <p role="alert">{tr("请检查账号登录和队列暂停状态。")}</p>}
      <div className="team-picks">
        {names.map((name) => {
          const doc = findEntry(lib, kind, name);
          return (
            <div key={name} className="team-pick">
              <input
                type="checkbox"
                aria-label={tr("选择") + " " + name}
                disabled={!!batch || loading}
                checked={selected.includes(name)}
                onChange={(e) =>
                  select(
                    e.target.checked
                      ? [...selected, name]
                      : selected.filter((n) => n !== name),
                  )
                }
              />
              <Button
                variant="link"
                aria-label={name}
                disabled={!!batch || loading}
                onClick={() => preview(name)}
              >
                <FileText />
                {name}
              </Button>
              {doc && (
                <small>
                  <Check />
                  {tr("本机 v")}{doc.versions.length}
                </small>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
