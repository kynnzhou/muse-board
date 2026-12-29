# 桌面交付验收 / Desktop delivery

## 给用户的发布说明

升级前保存草稿，等任务完成，处理待审批项，从托盘完全退出。核对发布包的 SHA-256，保留可信旧安装包和完整的升级前数据副本。安装位置与数据目录分开。卸载保留的资料可能包含登录状态，不能把卸载当作清除个人数据。

- **Windows 10/11 x64 安装版**。使用专用空目录或已登记目录。发布版 Setup 在缺失 WebView2 时需要联网安装运行时。原地升级沿用登记路径，换盘后旧程序文件仍在，请使用新的开始菜单入口。卸载时若出现“删除应用数据”，保持未勾选。
- **Windows x64 免安装 ZIP**。完整解压到新目录，保留旧目录以便切回。需要 WebView2。便携版和安装版共享当前用户数据。应用内更新会转为当前用户安装版，想继续免安装请手动换 ZIP。移除时只移走解压的程序文件，保留自行放入的素材。
- **Apple Silicon，macOS 13+**。手动安装用 ZIP，将 Muse Board.app 放入可写的应用程序目录。升级时替换应用包，卸载时只移走该应用包。更新用的 .app.tar.gz 不用于手动安装。
- **实验性 Linux x64**。DEB 用系统包管理器安装、升级和移除，选择普通移除，保留用户目录。AppImage 赋予执行权限后从独立目录启动，按版本并排存放，移除时只移走该文件。两种格式均手动升级。

## Release notes for users

Save drafts, finish tasks, resolve approvals and quit from the tray. Verify the release SHA-256 and keep the trusted previous package and a full pre-upgrade data copy. Application files and user data live separately. Retained data can include signed-in sessions. Uninstalling does not erase personal data.

- **Windows 10/11 x64 installer**. Choose a dedicated empty folder or the registered installation. Release Setup downloads WebView2 if missing. Updates reuse the registered path. Moving the installation leaves old files behind, so use the new Start menu entry. Leave “Delete app data” unchecked if offered.
- **Windows x64 portable ZIP**. Extract the entire archive into a fresh folder and keep the previous one. WebView2 is required. Both editions share the current user's data. In-app updates switch to a per-user installation. Use a new ZIP to stay portable. Remove only extracted program files and keep any media you added.
- **Apple Silicon, macOS 13+**. Extract the ZIP into a writable Applications folder. Replace Muse Board.app to upgrade. Remove only that bundle to uninstall. The .app.tar.gz is for the updater.
- **Experimental Linux x64**. Install or upgrade the DEB through the system package manager. Use normal removal and retain the home directory. Make the AppImage executable, keep each version in a separate location and remove only that file. Both formats use manual upgrades.

## 数据与回滚 / Data and rollback

| 平台 / Platform | 主数据目录 / Primary data directory |
| --- | --- |
| Windows | `%APPDATA%\local.muse.taskboard`，另保留 / also retain `%LOCALAPPDATA%\local.muse.taskboard` |
| macOS | `~/Library/Application Support/local.muse.taskboard` |
| Linux | `$XDG_DATA_HOME/local.muse.taskboard`，未设置时 / fallback `~/.local/share/local.muse.taskboard` |

1. 完全退出后备份整个测试档案，包含 SQLite 及其 WAL、SHM、素材库和导出文件。自定义下载目录另存。升级前后副本分别保管，不要混合不同时间点的数据库与日志。
2. 回滚时先保全新版数据，再用同一渠道的可信旧包。只在隔离副本验证旧版读取新版数据，兼容性未知或失败时，恢复升级前的完整副本到空目录，再启动匹配的旧版。升级后的新任务、设置和素材仅保留在新版副本中，勿覆盖它。
3. 回到新版时配对使用保留的新版副本。旧版期间的新改动不会自动合并。用户数据副本不得附在验收报告里。

1. With the app fully closed, back up the entire test profile including SQLite databases, WAL and SHM files, library and exports. Preserve custom downloads separately. Keep each snapshot intact.
2. Save the newer data before reverting to a trusted older package from the same channel. Test backward compatibility only on a disposable copy. If unverified or incompatible, restore the full pre-upgrade snapshot into an empty location before launching the matching old build. Preserve the newer snapshot for later tasks, settings and assets.
3. Pair the newer snapshot with the newer build when returning. Changes made during rollback are not merged automatically. Never attach profiles to a test report.

## 离线与实机验收 / Offline and device checks

只用隔离测试机和无凭据的虚构档案。准备一条任务、一个员工、一份归档素材和一份导出，记录编号和文件摘要。按下表每条渠道单独执行，使用两个不同的已关闭档案副本。程序替换后、首次启动前做 upgrade，自动重启无法截取时记录跳过原因，再做 migrated。回滚恢复后首次启动前做 rollback。重新安装新版，核对新版新增素材，退出后分开留存卸载前后副本，做 uninstall。重装后确认任务、员工、素材可读并能导出，外部下载、手动放入安装目录的文件仍在。

Use an isolated machine and synthetic profiles without credentials. Seed a task, employee, archived asset and export. Record IDs and digests. Repeat for each channel using distinct, closed profile copies. Check upgrade before first launch. If automatic restart prevents this, record the skipped step and run migrated after shutdown. Check rollback after restoring and before reopening. Return to the new build, confirm new media, quit and compare copies taken before and after uninstall. Reinstall and verify task, employee, library, export, external downloads and unrelated files in the program directory.

~~~sh
python -B tests/test_desktop_delivery.py -v
python scripts/verify-desktop-data.py upgrade old replaced
python scripts/verify-desktop-data.py migrated old newer
python scripts/verify-desktop-data.py rollback old restored
python scripts/verify-desktop-data.py uninstall before-removal retained
~~~

路径为主数据目录的独立测试副本。脚本只读，要求非空的 `board-work.sqlite3`、`asset_library/index.sqlite3` 和至少一个非空归档文件。除 migrated 外核对所有相对文件名、长度和 SHA-256。migrated 允许数据库变化和新增文件，仅比对旧素材及导出。数据库内容兼容性仍需启动对应测试版本确认。

Paths refer to separate test copies of the primary data directory. The read-only checker requires nonempty task and library databases and a nonempty archived asset. It compares relative filenames, sizes and SHA-256. Only migrated permits database changes and additions, checking existing library media and exports. Verify database readability separately with the matching test build.

### 分平台记录 / Platform record

本次离线基线为 `9e4ba29` 加工作区改动，Windows 上使用 Python 3.12、NSIS 3.12 和 Git Bash。5 项独立测试通过。使用占位文件编译 0.12.2 和 0.12.3-beta.8，未运行安装器。Linux 检查用模拟的 dpkg-deb 和 file 输出，接受 amd64，拒绝错误架构和旧版 AppImage。

The offline baseline was `9e4ba29` plus working changes on Windows with Python 3.12, NSIS 3.12 and Git Bash. Five tests passed. Both 0.12.2 and 0.12.3-beta.8 compiled with inert payloads. No installer ran. Mocked dpkg-deb and file outputs accepted amd64 and rejected wrong architectures and a stale AppImage.

每行另记日期、系统与架构、源码提交、版本对、包摘要、实测结果和脱敏证据。模拟与实机分别判定。 / Record date, OS, architecture, commit, version pair, package digests, observations and redacted evidence per row. Track simulation and device results separately.

| 渠道 / Channel | 额外验收点 / Additional checks | 本次离线覆盖 / Offline coverage | 实机 / Device |
| --- | --- | --- | --- |
| Windows x64 Setup | 中英文、原地更新、换盘、旧卸载器保留新入口 / Both languages, in-place update, relocation, old uninstall keeps new entry | NSIS 空壳编译与删除清单 / Stub compilation and delete list | 待验 / Pending |
| Windows MSVC NSIS | 保留数据默认值和更新流程 / Retention default and update path | 模板条件 / Template guards | 待验 / Pending |
| Windows x64 ZIP | 解压、手动升级、转安装版 / Extraction, manual update, conversion | 模拟 ZIP 文件清单 / Fixture ZIP contents | 待验 / Pending |
| macOS arm64 | 应用包替换、更新归档单一根目录 / Bundle replacement and single archive root | 模拟命令与标识校验 / Mocked tools and identity | 待验 / Pending |
| Linux x64 DEB | 包名、升级、降级、普通移除 / Package ID, upgrade, downgrade, removal | 模拟架构筛选 / Mocked architecture | 待验 / Pending |
| Linux x64 AppImage | 可执行、版本切换、移除 / Executability, version switch, removal | 模拟版本和架构筛选 / Mocked version and architecture | 待验 / Pending |
