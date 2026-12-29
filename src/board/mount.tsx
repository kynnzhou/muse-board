import { createRoot, type Root } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import type { ManagerSnapshot } from "../types";
import { BoardQueue, busy } from "./queue";
import type { BoardState } from "./queue";
import { readBoardState } from "./boardState";
import { pendingUpdateWork } from "./updateWork";
import { queueKey } from "./studioQueue";
import { Board, type BoardProps } from "./Board";

let root: Root | undefined;
let active = false;
let shared = false;
const queue = new BoardQueue({
  send: (uuid, content, boardContext, original) =>
    invoke<ManagerSnapshot>("send_direct_message", {
      providerId: "muse",
      uuid,
      content,
      boardContext,
      boardReceipt: { requestId: crypto.getRandomValues(new Uint32Array(4)).join("-"), original: original ?? content },
    }),
  read: () => readBoardState(command => invoke<BoardState>(command)),
});
export async function boardHasPendingWork() {
  // Board polling stops when the update dialog replaces the board.
  const reservations = await invoke<typeof queue.reservations>("board_workspace", { action: "task_reservations", args: {} });
  return queue.count > 0 || queue.active > 0 || queue.rows().some(row => busy(row.phase) || row.topics?.length) ||
    pendingUpdateWork(reservations, localStorage.getItem(queueKey));
}
export function updateBoard(state: ManagerSnapshot) {
  if (root) queue.update(state);
}
export function mountBoard(
  open: boolean,
  state: ManagerSnapshot,
  actions: Omit<BoardProps, "open" | "queue" | "demo">,
) {
  if (!open && !active && !actions.lake && !shared) return;
  shared = !!actions.lake;
  if (!root) {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    // Background dispatch still needs fresh state even when the board is hidden.
    const refresh = () => {
      if ((active && !document.hidden) || queue.count || queue.active) void queue.refresh();
    };
    window.setInterval(refresh, 5000);
    document.addEventListener("visibilitychange", refresh);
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
