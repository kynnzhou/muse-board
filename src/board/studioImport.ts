export type Kind = "image" | "video";
export type Row = {
  line: number;
  prompt: string;
  kind: string;
  mode: string;
  reference: string;
  repeat: string;
};
export type Input = { line: number; prompt: string; kind: Kind; referenceIds: string[]; repeat: number };
export const maxJobs = 1000;

export function blankRow(line: number, kind: Kind, repeat = "1"): Row {
  return { line, kind, mode: "text", prompt: "", reference: "", repeat };
}

// CSV records span physical lines. Preserve the first line for result attribution.
function csvRecords(text: string) {
  const records: { line: number; fields: string[] }[] = [];
  let line = 1, start = 1, value = "", quoted = false, closed = false;
  let fields: string[] = [];
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') { value += c; i++; }
      else { quoted = false; closed = true; }
    } else if (c === "," || c === "\n") {
      fields.push(value.trim());
      value = "";
      closed = false;
      if (c === "\n") {
        if (fields.length > 1 || fields[0]) records.push({ line: start, fields });
        fields = [];
        start = line + 1;
      }
    } else if (c === '"' && !value.trim() && !closed) quoted = true;
    else if (c === '"' || (closed && c.trim())) throw Error("第 " + line + " 行的 CSV 引号格式有误");
    else value += c;
    if (c === "\n") line++;
  }
  if (quoted) throw Error("第 " + start + " 行的 CSV 引号未闭合");
  return records;
}

export function parseRows(raw: string, kind: Kind, repeat: string, filename?: string): Row[] {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/[\0\uFFFD]/.test(text)) throw Error("请使用 UTF-8 文本");
  if (filename && !/\.(csv|txt)$/i.test(filename)) throw Error("请选择 TXT 或 CSV 文件");
  const csv = filename ? /\.csv$/i.test(filename) : /^\s*"?prompt"?\s*(,|$)/im.test(text.trimStart().split("\n")[0]);
  let rows: Row[];
  if (csv) {
    const [first, ...rest] = csvRecords(text);
    const header = first?.fields.map(x => x.toLowerCase()) ?? [];
    if (!header.includes("prompt") || new Set(header).size !== header.length)
      throw Error("CSV 表头需含 prompt，列名不能重复");
    rows = rest.map(({ fields, line }) => {
      if (fields.length > header.length) throw Error("第 " + line + " 行列数过多，含逗号的提示词请加双引号");
      const get = (key: string) => fields[header.indexOf(key)] || "";
      const reference = get("reference");
      return { line, prompt: get("prompt"), kind: get("kind").toLowerCase() || kind,
        mode: get("mode").toLowerCase() || (reference ? "reference" : "text"), reference,
        repeat: get("repeat") || repeat };
    });
  } else {
    rows = text.split("\n").flatMap((s, i) => {
      const prompt = s.trim();
      return !prompt || prompt.startsWith("#") ? [] : [{ ...blankRow(i + 1, kind, repeat), prompt }];
    });
  }
  if (!rows.length) throw Error("没有可导入的提示词");
  if (rows.length > maxJobs) throw Error("每批最多 1000 项，请分批导入");
  return rows;
}

export function promptError(text: string) {
  if (!text.trim()) return "请填写提示词";
  if (text.trim().length > 4000) return "提示词最多 4000 字";
  return "";
}

export function checkRow(row: Row, images: { id: string; name: string }[]): Input | string {
  const { line, kind, mode, repeat } = row;
  if (kind !== "image" && kind !== "video") return "请选择图片或视频";
  if (mode !== "text" && mode !== "reference") return "请选择文字或参考图模式";
  const error = promptError(row.prompt);
  if (error) return error;
  if (!/^[1-4]$/.test(repeat)) return "重复次数为 1–4 的整数";
  const referenceIds: string[] = [];
  if (mode === "text" && row.reference) return "文字模式不能附图，请切换模式或移除图片";
  if (mode === "reference") {
    const ref = row.reference.trim();
    if (!ref) return "请选择参考图";
    // Imported paths never grant access to local files. Resolve only archived images.
    const byId = images.find(x => x.id === ref);
    const matches = byId ? [byId] : images.filter(x => x.name === ref.split(/[\\/]/).at(-1));
    if (matches.length !== 1) return matches.length ? "有同名图片，请指定素材" : "参考图未找到，请上传或重新选择";
    referenceIds.push(matches[0].id);
  }
  return { line, kind, prompt: row.prompt.trim(), repeat: Number(repeat), referenceIds };
}

export function csvText(records: (string | number)[][]) {
  // Quoting alone does not prevent spreadsheet formula evaluation.
  return "\uFEFF" + records.map(record => record.map(field => {
    const text = String(field);
    return '"' + (/^\s*[=+@-]/.test(text) ? "'" : "") + text.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
}
