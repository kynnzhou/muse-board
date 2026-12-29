import type { BoardState } from "./queue";

export async function readBoardState(read: (command: string) => Promise<BoardState>): Promise<BoardState> {
  try {
    return await read("get_board_state");
  } catch (error) {
    // Frontend hot updates may run on a core predating compact snapshots.
    if (!/command get_board_state not found|unknown command[: ]+get_board_state/i.test(String(error))) throw error;
    return read("get_manager_state");
  }
}
