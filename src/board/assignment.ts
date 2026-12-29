import { findEntry, latest, sections, type Entry, type Library } from "./library.ts";

export type Choice = {
  kind: "role" | "skill";
  name: string;
  version: number;
  body: string;
  reason: string;
  selected: boolean;
};

// Match the public description of a skill, not examples, citations or past reviews.
const groups = [
  [
    "视频",
    "短片",
    "短剧",
    "分镜",
    "拍片",
    "剪辑",
    "运镜",
    "成片",
    "镜头",
    "剧组",
    "video",
    "cinematic",
    "storyboard",
    "mv",
  ],
  [
    "文章",
    "推文",
    "写稿",
    "写作",
    "撰稿",
    "文案",
    "公众号",
    "头条",
    "小红书",
    "article",
    "copywriting",
  ],
  [
    "项目管理",
    "项目经理",
    "派工",
    "分工",
    "排期",
    "任务拆解",
    "project management",
  ],
  ["配图", "海报", "封面", "插画", "生图", "绘图", "illustration"],
];
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
function contains(text: string, term: string) {
  return /^[a-z0-9]+$/.test(term)
    ? new RegExp("(^|[^a-z0-9])" + term + "($|[^a-z0-9])").test(text)
    : text.includes(term);
}
function matchSkill(doc: Entry, task: string) {
  const name = normalize(doc.name);
  if (contains(task, name)) return doc.name;
  const terms = doc.dispatch?.keywords
    .split(/[,，、\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (terms?.length) return terms.find((s) => contains(task, normalize(s)));
  const body = latest(doc).body;
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1];
  const description = header?.match(/^description:[ \t]*(.+)$/m)?.[1] ?? "";
  const title = body.match(/^#[ \t]+(.+)$/m)?.[1] ?? "";
  const meta = normalize([name, title, description].join(" "));
  for (const term of name.split(/[-_]/)) {
    if (
      term.length >= 2 &&
      !["skill", "prompt", "ai"].includes(term) &&
      contains(task, term)
    )
      return term;
  }
  for (const group of groups) {
    const hit = group.find((word) => contains(task, word));
    if (hit && group.some((word) => contains(meta, word))) return hit;
  }
  return undefined;
}

const choiceKey = (c: Pick<Entry, "kind" | "name">) => c.kind + ":" + c.name;

// An empty set means the user explicitly chose to send just the task.
export function selectedChoices(choices: Choice[]) {
  return new Set(choices.filter((c) => c.selected).map(choiceKey));
}

export function assignmentCurrent(lib: Library, choices: Choice[]) {
  return choices.every((c) => {
    if (!c.selected) return true;
    const doc = findEntry(lib, c.kind, c.name);
    // A deleted and recreated document can have the same version number.
    return !!doc && doc.versions.length === c.version && latest(doc).body === c.body;
  });
}

export function planAssignment(
  lib: Library,
  draft: string,
  retry?: ReadonlySet<string>,
): Choice[] {
  const task = normalize(draft);
  const roles = lib.items.filter((d) => d.kind === "role");
  const pinned = roles.find((d) => d.dispatch?.mode === "always");
  const matched = roles.filter(
    (d) => d.dispatch?.mode !== "manual" && contains(task, normalize(d.name)),
  );
  const role =
    pinned ??
    (roles.length === 1
      ? roles[0]
      : matched.length === 1
        ? matched[0]
        : undefined);
  const choices: Choice[] = [];
  for (const doc of lib.items) {
    if (doc.kind !== "role" && doc.kind !== "skill") continue;
    const mode = doc.dispatch?.mode ?? "auto";
    let reason = "";
    if (mode === "always" && (doc.kind === "skill" || doc === role))
      reason = "默认带上";
    if (mode === "auto") {
      if (doc.kind === "role") {
        if (doc === role) reason = roles.length === 1 ? "本岗规范" : "岗位名称";
      } else {
        const hit = matchSkill(doc, task);
        if (hit) reason = "匹配「" + hit + "」";
      }
    }
    choices.push({
      kind: doc.kind,
      name: doc.name,
      version: doc.versions.length,
      body: latest(doc).body,
      reason: reason || "手动选择",
      selected: retry?.has(choiceKey(doc)) ?? !!reason,
    });
  }
  return choices.sort(
    (a, b) =>
      Number(b.kind === "role") - Number(a.kind === "role") ||
      Number(b.selected) - Number(a.selected),
  );
}

const start = "\n\n【Muse Board · 本次任务参考资料】\n";
const end = "\n【参考资料结束】";
export function assignmentText(draft: string, choices: Choice[]) {
  const selected = choices.filter((c) => c.selected);
  const task = draft.trim();
  if (!selected.length) return task;
  return (
    task +
    start +
    "请按下列岗位和技能完成上面的任务，以本次任务要求为准。仅使用相关规范，不扩大授权范围。交付前逐项核对验收标准，说明未通过的项目及改进建议。无需修改技能或记忆文件。\n" +
    selected
      .map(
        (c) =>
          "\n## " +
          sections[c.kind] +
          " · " +
          c.name +
          " v" +
          c.version +
          "\n" +
          c.body,
      )
      .join("\n") +
    end
  );
}
// Historical messages have no saved draft, so strip the generated copy.
export function originalTask(text: string, saved?: string) {
  if (saved !== undefined) return saved;
  const at = text.indexOf(start);
  return at > 0 && text.endsWith(end) ? text.slice(0, at) : text;
}
