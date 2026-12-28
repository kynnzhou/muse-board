import { invoke } from "@tauri-apps/api/core";
import {
  append,
  checkText,
  findEntry,
  latest,
  validName,
  type Library,
  type Kind,
} from "./library.ts";

export type Employee = {
  id: string;
  name: string;
  handle: string;
  description: string;
  avatar: number;
  accountId: string | null;
  files: Record<string, string>;
  binaryFiles?: Record<string, string>;
  revision: number;
  updatedAt: number;
  autoSwap: boolean;
  autoTargets?: string[];
  swapMode?: SwapMode;
  syncEnabled?: boolean;
};
export type Snapshot = {
  snapshotId: string;
  createdAt: number;
  employee: Employee;
};
type Profile = Pick<Employee, "name" | "handle" | "description" | "avatar">;
type Change = Partial<Profile & Pick<Employee, "files" | "autoSwap" | "autoTargets" | "swapMode" | "syncEnabled">>;
export type SwapMode = "merge" | "clean";
export type RemoteOptions = {
  accountId: string;
  mode: SwapMode;
  operation: "pull" | "push" | "swap";
};
export type RemotePreview = {
  token: string;
  changes: { path: string; kind: "add" | "update" | "delete" }[];
};
export type RemoteStatus = {
  pending: boolean;
  canUndo: boolean;
  accountId?: string;
  error?: string | null;
  automatic?: boolean;
  reason?: string | null;
};

function request<T>(action: string, args: object = {}) {
  return invoke<T>("board_workspace", { action, args });
}
// Never retry a write against a revision the user has not reviewed.
function version({ id, revision }: Employee) {
  return { id, revision };
}
export const employees = {
  list: () => request<Employee[]>("employee_list"),
  create: (profile: Profile & Partial<Pick<Employee, "accountId" | "files">>) =>
    request<Employee>("employee_create", profile),
  update: (e: Employee, change: Change) =>
    request<Employee>("employee_update", { ...version(e), ...change }),
  swap: (e: Employee, accountId: string | null, mode: SwapMode) =>
    request<Employee>("employee_swap", { ...version(e), accountId, mode }),
  undo: (e: Employee) => request<Employee>("employee_undo", version(e)),
  remotePreview: (e: Employee, options: RemoteOptions) =>
    request<RemotePreview>("employee_remote_preview", { ...version(e), ...options }),
  remoteApply: (e: Employee, options: RemoteOptions, token: string) =>
    request<Employee>("employee_remote_apply", { ...version(e), ...options, token }),
  remoteStatus: (e: Employee) => request<RemoteStatus>("employee_remote_status", version(e)),
  remoteRetry: (e: Employee) => request<Employee>("employee_remote_retry", version(e)),
  remoteUndo: (e: Employee) => request<Employee>("employee_remote_undo", version(e)),
  snapshots: (id: string) => request<Snapshot[]>("employee_snapshots", { id }),
  restore: (e: Employee, snapshotId: string) =>
    request<Employee>("employee_restore", { ...version(e), snapshotId }),
  remove: (e: Employee, confirmName: string) =>
    request<true>("employee_delete", { ...version(e), confirmName }),
  importZip: (data: string, name: string) =>
    request<Employee>(
      "employee_import",
      name.trim() ? { data, name: name.trim() } : { data },
    ),
  exportZip: (e: Employee, snapshotId?: string) =>
    request<{ data: string }>(
      "employee_export",
      snapshotId ? { id: e.id, snapshotId } : version(e),
    ),
};

export const homeFiles: Record<string, string> = {
  "IDENTITY.md": "身份",
  "SOUL.md": "风格",
  "MEMORY.md": "全局记忆",
  "USER.md": "用户偏好",
  "AGENTS.md": "工作规范",
  "TOOLS.md": "工具",
  "HEARTBEAT.md": "心跳",
  "PROACTIVE_PREFERENCES.md": "主动偏好",
};

// Team entries in different categories can have the same name.
const folders: Record<Kind, string> = {
  role: "memory/roles/",
  review: "memory/reviews/",
  memory: "memory/topics/",
  skill: "workspace/custom-skills/",
};
export function teamPath(kind: Kind, name: string) {
  if (!validName(name)) throw Error("资料名称无效");
  const home = name + ".md";
  if (
    Object.hasOwn(homeFiles, home) &&
    kind === (name === "MEMORY" ? "memory" : "role")
  )
    return home;
  return folders[kind] + name + (kind === "skill" ? "/SKILL.md" : ".md");
}
function teamTarget(path: string): { name: string; kind: Kind } | undefined {
  if (Object.hasOwn(homeFiles, path))
    return {
      kind: path === "MEMORY.md" ? "memory" : "role",
      name: path.slice(0, -3),
    };
  for (const kind of Object.keys(folders) as Kind[]) {
    if (!path.startsWith(folders[kind])) continue;
    const name = path.slice(
      folders[kind].length,
      -(kind === "skill" ? "/SKILL.md" : ".md").length,
    );
    if (validName(name) && teamPath(kind, name) === path) return { kind, name };
  }
}
export type Transfer = {
  kind: Kind;
  name: string;
  path: string;
  body: string;
  before?: string;
};
export function transfers(
  files: Employee["files"],
  lib: Library,
  intoEmployee: boolean,
): Transfer[] {
  if (intoEmployee)
    return lib.items.map((doc) => {
      const { kind, name } = doc,
        path = teamPath(kind, name);
      return { kind, name, path, body: latest(doc).body, before: files[path] };
    });
  return Object.entries(files).flatMap(([path, body]) => {
    const target = teamTarget(path);
    if (!target) return [];
    const doc = findEntry(lib, target.kind, target.name);
    return [{ ...target, path, body, before: doc && latest(doc).body }];
  });
}
export function importTeam(files: Employee["files"], rows: Transfer[]) {
  const next = { ...files };
  for (const row of rows) {
    checkText(row.body);
    next[row.path] = row.body;
  }
  return next;
}
export function exportTeam(lib: Library, rows: Transfer[], handle: string, source = "来自员工 @") {
  return rows.reduce(
    (next, row) =>
      append(next, row.kind, row.name, row.body, source + handle),
    lib,
  );
}
export function profilePaths(e: Employee) {
  return [...Object.keys(e.files), ...Object.keys(e.binaryFiles ?? {})];
}
export function profileChanges(before: Employee, after: Employee) {
  return fileChanges(before.files, after.files, before.binaryFiles, after.binaryFiles);
}
export function fileChanges(
  before: Employee["files"],
  after: Employee["files"],
  oldBinary: Employee["files"] = {},
  newBinary: Employee["files"] = {},
) {
  const paths = [before, after, oldBinary, newBinary].flatMap(Object.keys);
  return [...new Set(paths)]
    .sort()
    .flatMap((path) => {
      if (before[path] === after[path] && oldBinary[path] === newBinary[path]) return [];
      return [
        {
          path,
          action: !Object.hasOwn(before, path) && !Object.hasOwn(oldBinary, path)
            ? "新增"
            : !Object.hasOwn(after, path) && !Object.hasOwn(newBinary, path)
              ? "移除"
              : "修改",
        },
      ];
    });
}
export function zipData(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
export function zipBlob(data: string) {
  // Decode aligned base64 blocks without building a JS array of every byte in the archive.
  const parts: BlobPart[] = [];
  for (let i = 0; i < data.length; i += 65536) {
    const raw = atob(data.slice(i, i + 65536));
    const part = new Uint8Array(raw.length);
    for (let j = 0; j < part.length; j++) part[j] = raw.charCodeAt(j);
    parts.push(part);
  }
  return new Blob(parts, { type: "application/zip" });
}
// Snapshots are pre-write copies. Only this employee's latest copy at the target can add files.
export function swapPreview(
  e: Employee,
  history: Snapshot[],
  accountId: string | null,
  mode: SwapMode,
) {
  const previous = accountId
    ? history
        .filter(
          (s) => s.employee.id === e.id && s.employee.accountId === accountId,
        )
        .sort((a, b) => b.employee.revision - a.employee.revision)[0]?.employee
    : undefined;
  const changes = previous ? profilePaths(previous).flatMap(
    (path) => {
      const body = previous.files[path];
      if (path.startsWith("config/") || (e.files[path] === body &&
        e.binaryFiles?.[path] === previous.binaryFiles?.[path])) return [];
      const action = Object.hasOwn(e.files, path) || Object.hasOwn(e.binaryFiles ?? {}, path)
        ? "保留当前内容"
        : mode === "merge"
          ? "补入"
          : "不补入";
      return [{ path, body, action }];
    },
  ) : [];
  return { previous, changes };
}
