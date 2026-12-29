import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BookOpen, FileArchive, FolderPlus } from "lucide-react";
import { getLanguage } from "../i18n";
import { Button } from "./Button";
import "./agent-skill.css";

type Action = "skill_install" | "skill_export_zip";
const messages = {
  skill_exists: [
    "同名目录或文件已存在，未覆盖。请选择其他目录。",
    "That folder or file already exists. Nothing was overwritten. Choose another folder.",
  ],
  skill_invalid_directory: [
    "目录不可用，请重新选择。",
    "This folder is unavailable. Choose another folder.",
  ],
  skill_write_failed: [
    "无法写入，请检查目录权限和可用空间后重试。",
    "Could not write the skill. Check folder permissions and free space, then retry.",
  ],
  picker_failed: ["无法打开目录选择器，请重试。", "Could not open the folder picker. Try again."],
} as const;

export function AgentSkill() {
  const en = getLanguage() === "en";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<keyof typeof messages>();
  const [result, setResult] = useState<{ action: Action; path: string }>();

  async function save(action: Action) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    let directory: string | null = null;
    try {
      directory = await invoke<string | null>("pick_download_directory", {
        currentDirectory: null,
      });
      if (!directory) return;
      const { path } = await invoke<{ path: string }>("board_workspace", {
        action,
        args: { directory },
      });
      setResult({ action, path });
    } catch (err) {
      if (!directory) setError("picker_failed");
      else if (err === "skill_exists" || err === "skill_invalid_directory") setError(err);
      else setError("skill_write_failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="agent-skill">
      <div className="agent-skill-row">
        <BookOpen aria-hidden="true" />
        <b>{en ? "Agent skill" : "Agent 技能"}</b>
        <small>muse-board · 中文 / English</small>
      </div>
      <p>
        {en
          ? "Teach an agent to check jobs, generate media and follow up on employee tasks through MCP. The skill contains no keys."
          : "让 Agent 通过 MCP 查询作业、生成图片或视频、跟进员工任务。技能包不含密钥。"}
      </p>
      <small>
        {en
          ? "Select your client’s skills folder to create muse-board/SKILL.md, or choose a destination for muse-board.zip. Existing files are preserved."
          : "选择客户端的 skills 目录，新建 muse-board/SKILL.md。也可另选目录导出 muse-board.zip。已有文件不会被覆盖。"}
      </small>
      <div className="agent-skill-row" aria-busy={busy}>
        <Button disabled={busy} onClick={() => save("skill_install")}>
          <FolderPlus aria-hidden="true" />
          {en ? "Install skill…" : "安装技能…"}
        </Button>
        <Button disabled={busy} onClick={() => save("skill_export_zip")}>
          <FileArchive aria-hidden="true" />
          {en ? "Export ZIP…" : "导出 ZIP…"}
        </Button>
      </div>
      {error && <p role="alert">{messages[error][en ? 1 : 0]}</p>}
      {result && (
        <p role="status">
          {result.action === "skill_install"
            ? en ? "Installed. Reload skills in your client." : "安装成功，请在客户端重新加载技能。"
            : en ? "Exported. Extract the ZIP into your client’s skills folder." : "导出成功，请将 ZIP 解压到客户端的 skills 目录。"}
          <code>{result.path}</code>
        </p>
      )}
    </section>
  );
}
