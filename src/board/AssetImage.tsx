import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ImageOff, Images } from "lucide-react";
import { text } from "./productionLanguage";

// Serial decoding caps the peak memory of large originals. The viewport owns
// pending work so scrolling past a thumbnail removes it before the next IPC.
const pending = new Set<() => Promise<void>>();
let loading = false;
async function pump() {
  if (loading) return;
  loading = true;
  try {
    for (const job of pending) {
      pending.delete(job);
      await job();
    }
  } finally { loading = false; }
}

export function AssetImage({ id, name, full = false }: { id: string; name: string; full?: boolean }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState("");
  useEffect(() => {
    let live = true;
    let visible = full;
    setSrc("");
    async function load() {
      try {
        const data = await invoke<string>("board_workspace", { action:"asset_preview", args:{ id, thumbnail: !full } });
        if (live && visible) setSrc(data);
      } catch { if (live && visible) setSrc("error"); }
    }
    if (full) {
      void load();
      return () => { live = false; };
    }
    const observer = new IntersectionObserver(entries => {
      if (!live) return;
      visible = entries[entries.length - 1].isIntersecting;
      if (visible) {
        pending.add(load);
        void pump();
      } else {
        pending.delete(load);
        setSrc("");
      }
    }, { rootMargin: "160px" });
    observer.observe(frame.current!);
    return () => { live = false; pending.delete(load); observer.disconnect(); };
  }, [id, full]);
  return <span ref={frame} className="lake-image">{src === "error" ? <ImageOff aria-label={text("预览不可用","Preview unavailable")}/> : src ? <img src={src} alt={name}/> : <Images/>}</span>;
}
