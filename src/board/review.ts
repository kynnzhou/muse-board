import { invoke } from "@tauri-apps/api/core";

import { reviewPresentation, type MuseDiscoveryHealth, type MuseReviewReport } from "./review-status";
export { reviewMessages } from "./review-status";

const reports = new Map<
  string,
  { time: number; status: string; clicks: number; health?: MuseDiscoveryHealth }
>();
const pending = new Set<string>();
const selector = "[data-muse-watch]";
function paint(node: HTMLElement, id: string) {
  const report = reports.get(id);
  if (!report) return;
  const { status, clicks, health } = report;
  const { summary, tone, title } = reviewPresentation(status, clicks, health);
  if (node.textContent !== summary) node.textContent = summary;
  if (node.dataset.tone !== tone) node.dataset.tone = tone;
  if (node.title !== title) node.title = title;
  if (node.dataset.reviewStatus !== status) node.dataset.reviewStatus = status;
}
// Status requests can settle together. Scan the current DOM once per frame,
// including replacements mounted while a request was in flight.
let paintFrame = 0;
function schedulePaint() {
  if (paintFrame) return;
  paintFrame = requestAnimationFrame(() => {
    paintFrame = 0;
    if (document.hidden || document.getElementById("app")?.inert) return;
    document.querySelectorAll<HTMLElement>(selector).forEach(el => paint(el, el.dataset.museWatch!));
  });
}
// Only read status for opted-in rows. Never switch accounts or refresh the shell.
export function refreshReviewRows() {
  if (document.hidden || document.getElementById("app")?.inert) return;
  const nodes = document.querySelectorAll<HTMLElement>(selector);
  const visible = new Set(Array.from(nodes, (node) => node.dataset.museWatch));
  for (const id of reports.keys()) if (!visible.has(id)) reports.delete(id);
  nodes.forEach((node) => {
    const uuid = node.dataset.museWatch!;
    paint(node, uuid);
    if (pending.has(uuid) || Date.now() - (reports.get(uuid)?.time ?? 0) < 2800)
      return;
    pending.add(uuid);
    void invoke<MuseReviewReport>("muse_review_status", { uuid })
      .then(([status, clicks, health]) => {
        reports.set(uuid, { time: Date.now(), status, clicks, health });
      })
      .catch(() => {
        reports.set(uuid, {
          time: Date.now(),
          status: "unavailable",
          clicks: 0,
        });
      })
      .finally(() => {
        pending.delete(uuid);
        schedulePaint();
      });
  });
}
