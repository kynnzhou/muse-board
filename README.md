# Muse Board

用于在 macOS 和 Windows 管理多个 Muse 账号、并行派发任务及查看后台审批状态。

- [使用与构建指南](MUSE-BOARD.md)
- [数据与网络说明](PRIVACY.md)
- [许可文本](LICENSE)

桌面入口位于 `src/main.ts`，会话界面样式位于 `src/board/shell.css`，任务与账号管理位于 `src/board/Board.tsx`。原生窗口和账号保活由 `src-tauri/src/session_manager` 管理。
