// Animate only the arriving content. Never delay actions or native WebView layout.
export function motionMode() {
  const root = document.documentElement;
  return !root.hasAttribute("data-lake") || root.dataset.reduceMotion === "true" || root.dataset.perfMode === "true" || matchMedia("(prefers-reduced-motion: reduce)").matches
    ? "off" : root.dataset.lakeMotion;
}
const running = new WeakMap<Element, Animation>();
export function arrive(element: Element | null, offset = "translateY(6px)", duration = 190) {
  const mode = motionMode();
  if (!element) return;
  running.get(element)?.cancel();
  if (mode === "off" || !element.animate) return;
  const animation = element.animate(mode === "simple" ? [{opacity:.7},{opacity:1}] : [
    { opacity:.48, transform:offset }, { opacity:1, transform:"none" }
  ], { duration:mode === "simple" ? 100 : duration, easing:"cubic-bezier(.2,.75,.25,1)" });
  running.set(element,animation);
  animation.onfinish = () => running.delete(element);
  return animation;
}

// The desktop replaces chat DOM on every streaming update. The old tail must
// still be present, otherwise this is a topic change or history navigation.
const tails = new Map<string,string>();
export function updateChatMotion() {
  for (const list of document.querySelectorAll<HTMLElement>(".group-messages[data-chat-scroll-key]")) {
    const key = list.dataset.chatScrollKey!;
    const last = list.querySelector<HTMLElement>(".group-msg[data-msg-id]:last-of-type");
    const id = last?.dataset.msgId;
    const before = tails.get(key);
    if (!id || !last) { tails.delete(key); continue; }
    if (id === before) continue;
    tails.delete(key);
    tails.set(key,id);
    if (tails.size > 32) tails.delete(tails.keys().next().value!);
    if (before && list.querySelector('[data-msg-id="' + CSS.escape(before) + '"]')) arrive(last);
  }
}

let lastOverlay = "";
let lastToast = "";
export function updateOverlayMotion(kind:string) {
  const tab = document.querySelector<HTMLElement>(".settings-nav-item.active")?.dataset.settingsTab;
  const overlay = kind + (tab || "");
  if (overlay !== lastOverlay) {
    if (kind === "settings" && lastOverlay.startsWith("settings")) arrive(document.querySelector(".settings-tab-body"));
    else if (kind !== "settings") arrive(document.querySelector(".inline-modal .modal-card"), "translateY(6px) scale(.99)", 175);
    lastOverlay = overlay;
  }
  const toast = document.querySelector(".wx-top-toast-text");
  const value = toast?.textContent || "";
  if (value && value !== lastToast) arrive(toast, "translateY(-4px)", 155);
  lastToast = value;
}
