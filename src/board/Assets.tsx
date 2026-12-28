import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, File, FileAudio, FileImage, FileVideo, RefreshCw } from "lucide-react";
import { t } from "../i18n";
import { Button } from "./Button";
import "./assets.css";

type Asset = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  archivedAtMs: number;
  sourceKind: "direct" | "group";
  sourceId: string;
  sourceMessageId: string;
  providerId: string | null;
  accountUuid: string | null;
  taskId: string | null;
};

function sourceLabel(asset: Asset) {
  const { sourceKind, sourceId, sourceMessageId, providerId, accountUuid } = asset;
  const account = [providerId, accountUuid?.slice(-8)].filter(Boolean).join(" ");
  const topic = sourceKind === "group" ? sourceId : sourceId.split(":").slice(2).join(":");
  return [sourceKind === "group" ? t("群聊") : t("单聊"), account, topic.slice(-8),
    t("消息 {0}", sourceMessageId.slice(-8))].filter(Boolean).join(" · ");
}

export function Assets() {
  const [items, setItems] = useState<Asset[]>([]);
  const [revision, refresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    invoke<Asset[]>("board_workspace", { action: "asset_list", args: {} })
      .then((rows) => { if (active) setItems(rows); })
      .catch(() => { if (active) setError(t("读取归档列表失败，请刷新重试。")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);

  async function openOriginal(id: string) {
    setOpening(id);
    setError("");
    try {
      await invoke("board_workspace", { action: "asset_open", args: { id } });
    } catch (reason) {
      setError(reason === "不支持直接打开此文件类型" ? t("不支持直接打开此文件类型") : t("无法打开原件，请检查文件或从会话重新归档。"));
    } finally {
      setOpening("");
    }
  }

  return (
    <main className="mb-main mb-assets">
      <div className="mb-heading">
        <h1>{t("附件归档")}</h1>
        <Button onClick={() => refresh((n) => n + 1)} disabled={loading || !!opening}>
          <RefreshCw size={15} />{t("刷新")}
        </Button>
      </div>
      <p>{t("原件保存在本机，清理会话缓存后仍可打开。")}</p>
      {error && <p role="alert">{error}</p>}
      {loading ? <p role="status">{t("加载中…")}</p> : !items.length ? !error && (
        <div className="mb-assets-empty">
          <Archive size={30} strokeWidth={1.5} />
          {t("在单聊或群聊中点击附件旁的「归档」，原件就会显示在这里。")}
        </div>
      ) : (
        <ul aria-label={t("附件归档")}>
          {items.map((asset) => {
            const Icon = asset.mimeType.startsWith("image/") ? FileImage
              : asset.mimeType.startsWith("video/") ? FileVideo
              : asset.mimeType.startsWith("audio/") ? FileAudio : File;
            return (
              <li key={asset.id}>
                <Icon size={21} aria-hidden />
                <div>
                  <strong dir="auto" title={asset.name}>{asset.name}</strong>
                  <span>{sourceLabel(asset)}</span>
                  <span>{asset.sizeBytes.toLocaleString()} B · {new Date(asset.archivedAtMs).toLocaleString()}</span>
                </div>
                <Button disabled={!!opening} onClick={() => void openOriginal(asset.id)}>
                  {opening === asset.id ? t("打开中…") : t("打开原件")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
