import { boardLocale, tr } from "./boardMessages";
import { BookOpen } from "lucide-react";
import type { Choice } from "./assignment";
import { Button } from "./Button";

export function AssignmentReview({
  choices,
  disabled = false,
  update,
  text,
}: {
  choices: Choice[] | null | undefined;
  disabled?: boolean;
  update: (next: Choice[]) => void;
  text: string;
}) {
  if (choices === undefined)
    return <small role="status">{tr("正在匹配本机岗位与技能…")}</small>;
  if (choices === null)
    return (
      <div className="mb-assignment" role="alert">
        {tr("无法读取此账号的本机档案，请返回重试或仅发送任务。")}
        <Button disabled={disabled} onClick={() => update([])}>{tr("仅发送任务")}</Button>
      </div>
    );
  if (!choices.length) return null;
  const count = choices.filter((c) => c.selected).length;
  const over = text.length - 60000;
  return (
    <div className="mb-assignment">
      <div className="mb-attach-head">
        <BookOpen />
        <strong>{tr("随任务发送")}</strong>
        <small>
          {tr("{0} 份 · {1} 字符", count, text.length.toLocaleString(boardLocale()))}
        </small>
        {count > 0 && (
          <Button
            variant="link"
            disabled={disabled}
            onClick={() =>
              update(choices.map((c) => ({ ...c, selected: false })))
            }
          >
            {tr("全部取消")}
          </Button>
        )}
      </div>
      <div className="mb-choices">
        {choices.map((c, i) => (
          <label key={c.kind + c.name}>
            <input
              type="checkbox"
              disabled={disabled}
              checked={c.selected}
              onChange={() =>
                update(
                  choices.map((item, j) =>
                    i === j
                      ? { ...item, selected: !c.selected }
                      : c.kind === "role" && item.kind === "role"
                        ? { ...item, selected: false }
                        : item,
                  ),
                )
              }
            />
            <span>{c.kind === "role" ? tr("岗位") : tr("技能")}</span>
            <b>
              {c.name} <small>v{c.version}</small>
            </b>
            <small>{c.reason.startsWith("匹配「") ? tr("匹配「{0}」", c.reason.slice(3, -1)) : tr(c.reason)}</small>
          </label>
        ))}
      </div>
      {over > 0 && (
        <div role="alert">
          {tr("超出 60,000 字符上限 {0} 字符。请取消部分资料或缩短任务。", over.toLocaleString(boardLocale()))}
        </div>
      )}
      {count > 0 ? (
        <details>
          <summary>{tr("预览发送全文 · 资料正文会保留在该账号的单聊中")}</summary>
          <pre>{text}</pre>
        </details>
      ) : (
        <small>{tr("仅发送任务，可勾选本机资料。")}</small>
      )}
    </div>
  );
}
