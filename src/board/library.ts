export const sections = {
  role: "岗位档案",
  skill: "专业技能",
  memory: "专题记忆",
  review: "经验复盘",
} as const;
export type Kind = keyof typeof sections;
export type RemoteKind = "skill" | "memory";
export type Revision = { body: string; at: number; reason: string };
export type DispatchRule = {
  mode: "auto" | "always" | "manual";
  keywords: string;
};
export type Entry = {
  kind: Kind;
  name: string;
  versions: Revision[];
  dispatch?: DispatchRule;
};
export type Library = { revision: number; items: Entry[] };
export const empty = (): Library => ({ revision: 0, items: [] });
export const latest = (doc: Entry) => doc.versions[doc.versions.length - 1];
export const findEntry = (lib: Library, kind: Kind, name: string) =>
  lib.items.find((d) => d.kind === kind && d.name === name);
export const isRemote = (kind: Kind): kind is RemoteKind =>
  kind === "skill" || kind === "memory";
export function validName(name: string) {
  return (
    /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(name) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)
  );
}
export function checkText(body: string) {
  if (!body.trim() || body.length > 24000 || /[\0\uFFFD]/.test(body))
    throw Error("请输入非空 UTF-8 文本，每份最多 24000 字符。");
}
export function append(
  lib: Library,
  kind: Kind,
  name: string,
  body: string,
  reason: string,
): Library {
  if (!validName(name))
    throw Error("名称以文字或数字开头，可用短横线、下划线，最多 80 字。");
  checkText(body);
  const doc = findEntry(lib, kind, name);
  if (doc && latest(doc).body === body)
    throw Error("与本机最新版相同，无需保存。");
  const versions = [...(doc?.versions ?? []), { body, at: Date.now(), reason }];
  return {
    revision: lib.revision + 1,
    items: [
      { ...doc, kind, name, versions },
      ...lib.items.filter((d) => d !== doc),
    ],
  };
}
export function parseFile(filename: string, body: string, kind: Kind) {
  if (!/\.md$/i.test(filename)) throw Error("请选择 .md 文件。");
  checkText(body);
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1];
  const id =
    kind === "skill" &&
    header?.match(/^name:[ \t]*["']?([\p{L}\p{N}_-]+)["']?[ \t]*\r?$/mu)?.[1];
  const name = id || filename.slice(0, -3);
  if (!validName(name) || (!id && kind === "skill" && /^skill$/i.test(name)))
    throw Error(
      "请将文件名改为技能或专题名称，仅使用文字、数字、短横线和下划线。",
    );
  return { name, body };
}

// Check the revision in the same transaction as the account-specific write.
export async function libraryStore(
  uuid: string,
  change?: { from: number; next: Library },
): Promise<Library> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("muse-board-library", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("members");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<Library>((resolve, reject) => {
      const tx = db.transaction("members", change ? "readwrite" : "readonly");
      const store = tx.objectStore("members");
      const req = store.get(uuid);
      let result: Library;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () =>
        reject(tx.error || Error("档案已在别处变更，请重新打开后再试。"));
      req.onsuccess = () => {
        result = req.result ?? empty();
        if (change) {
          if (result.revision !== change.from) return tx.abort();
          result = change.next;
          store.put(result, uuid);
        }
      };
    });
  } finally {
    db.close();
  }
}
