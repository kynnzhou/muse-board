# Muse Board

用于在 macOS 和 Windows 管理多个 Muse 账号、并行派发任务及查看后台审批状态。

- [协作指南](CONTRIBUTING.md) · 任务分支从 dev 创建，日常 PR 提交到 dev
- [使用与构建指南](MUSE-BOARD.md)
- [数据与网络说明](PRIVACY.md)
- [许可文本](LICENSE)

桌面入口位于 `src/main.ts`，会话界面样式位于 `src/board/shell.css`，任务与账号管理位于 `src/board/Board.tsx`。原生窗口和账号保活由 `src-tauri/src/session_manager` 管理。

## 下载安装

[前往最新正式版](https://github.com/kynnzhou/muse-board/releases/latest) · [全部版本](https://github.com/kynnzhou/muse-board/releases)

| 系统 | 0.12.4 首次安装 |
| --- | --- |
| macOS 13+，Apple 芯片 | [下载 ZIP](https://github.com/kynnzhou/muse-board/releases/download/v0.12.4/Muse-Board-0.12.4-macOS-Apple-Silicon.zip)，解压后将 Muse Board.app 放入「应用程序」 |
| Windows 10/11 x64 | [安装程序](https://github.com/kynnzhou/muse-board/releases/download/v0.12.4/Muse-Board-0.12.4-Windows-x64-Setup.exe) 或 [免安装 ZIP](https://github.com/kynnzhou/muse-board/releases/download/v0.12.4/Muse-Board-0.12.4-Windows-x64.zip) |

0.10.x 及更早版本请先保存草稿，等任务结束后从托盘完全退出，再手动升级一次。0.11.0 起可在应用中选择「检查更新」。下载后会校验更新包和版本，确认后安装并重启。Windows 免安装版在线升级后会转为当前用户安装版。

macOS 包采用本地签名，未经 Apple 公证。Windows 包为交叉编译，尚未进行 Windows 代码签名或实机验证。请核对正式版中的 SHA256SUMS.txt。

更新机制参考 [DeskBase](https://github.com/lzlkyb/deskbase)，保留其 [MIT 许可声明](notices/DeskBase-LICENSE.txt)。维护者请阅读[发布流程](RELEASING.md)。
