import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ImageOff, Images } from "lucide-react";
import { text } from "./productionLanguage";

// The archive returns full data URLs. Decode only visible items, serially for
// thumbnails, and release the original once the downsampled copy is ready.
let pending = Promise.resolve();
export function AssetImage({ id, name, full = false }: { id: string; name: string; full?: boolean }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState("");
  useEffect(() => {
    let live = true;
    async function load() {
      if (!live) return;
      try {
        const data = await invoke<string>("board_workspace", { action:"asset_preview", args:{id} });
        if (!live) return;
        if (full) { setSrc(data); return; }
        const image = new Image();
        image.src = data;
        await image.decode();
        if (!live) return;
        const scale = Math.min(1, 512 / Math.max(image.width, image.height));
        const thumb = document.createElement("canvas");
        thumb.width = Math.max(1, Math.round(image.width * scale));
        thumb.height = Math.max(1, Math.round(image.height * scale));
        thumb.getContext("2d")!.drawImage(image,0,0,thumb.width,thumb.height);
        setSrc(thumb.toDataURL("image/webp"));
      } catch { if (live) setSrc("error"); }
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      if (full) void load(); else pending = pending.then(load);
    });
    observer.observe(frame.current!);
    return () => { live = false; observer.disconnect(); };
  }, [id, full]);
  return <span ref={frame} className="lake-image">{src === "error" ? <ImageOff aria-label={text("预览不可用","Preview unavailable")}/> : src ? <img src={src} alt={name}/> : <Images/>}</span>;
}
