// Animate only the arriving content. Never delay actions or native WebView layout.
export function motionMode() {
  const root = document.documentElement;
  return !root.hasAttribute("data-lake") || matchMedia("(prefers-reduced-motion: reduce)").matches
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
