import { createRoot, type Root } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import type { ManagerSnapshot } from "../types";
import { BoardQueue, busy } from "./queue";
import { Board, type BoardProps } from "./Board";

let root: Root | undefined;
let active = false;
const queue = new BoardQueue({
  send: (uuid, content, boardContext, original) =>
    invoke<ManagerSnapshot>("send_direct_message", {
      providerId: "muse",
      uuid,
      content,
      boardContext,
      boardReceipt: { requestId: crypto.getRandomValues(new Uint32Array(4)).join("-"), original: original ?? content },
    }),
  read: () => invoke<ManagerSnapshot>("get_manager_state"),
});
export function boardHasPendingWork() {
  return queue.count > 0 || queue.active > 0 || queue.rows().some(row => busy(row.phase));
}
export function updateBoard(state: ManagerSnapshot) {
  if (root) queue.update(state);
}
export function mountBoard(
  open: boolean,
  state: ManagerSnapshot,
  actions: Omit<BoardProps, "open" | "queue" | "demo">,
) {
  if (!open && !active) return;
  if (!root) {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    window.setInterval(() => {
      if (active || queue.count || queue.active) void queue.refresh();
    }, 5000);
  }
  if (open && !active) void queue.refresh();
  const app = document.getElementById("app");
  if (app) {
    app.inert = open;
    if (open) app.setAttribute("aria-hidden", "true");
    else app.removeAttribute("aria-hidden");
  }
  active = open;
  updateBoard(state);
  root.render(<Board open={open} queue={queue} {...actions} />);
}
