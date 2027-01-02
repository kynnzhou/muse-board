# 桌面版发布流程

## 桌面交付检查 / Desktop release checks

发布说明、数据目录、升级与回滚步骤、各平台验收表见 [桌面交付验收 / Desktop delivery](tests/desktop-delivery.md)。发布前在仓库根目录执行离线测试。以下 Python 命令需要 Python 3.11+，可按系统改用 python3。

See the [release notes and platform checklist](tests/desktop-delivery.md) for retention and recovery steps. Run the offline tests from the repository root with Python 3.11+ before packaging. Use python3 where appropriate.

~~~sh
python -B tests/test_desktop_delivery.py -v
~~~

在仓库外准备输出目录，打包前核实 Windows 主程序和 DLL 的架构、来源和版本。脚本仅封装已准备的文件，不构建、不签名、不发布。示例中的 Windows 输入是下文第 3 步的 payload，macOS 输入为已验证的应用包。

Create the output directory outside the repository. Check the Windows executable and DLL architecture, origin and version before packaging. These commands package existing files without building, signing or publishing. Use the staged Windows payload from step 3 or the verified Apple Silicon bundle on its native host.

~~~sh
# Windows x64 ZIP, from the same payload as the release installer
python scripts/package-desktop.py windows ../staging/payload ../release
# macOS 13+ Apple Silicon, manual ZIP and updater tar.gz
python3 scripts/package-desktop.py macos "src-tauri/target/release/bundle/macos/Muse Board.app" ../release
~~~

Windows 原生 MSVC 构建用 `build-windows.ps1`，NSIS 资源配置在 `scripts/windows/resources.json`。原生包与下文的发布安装包使用不同的安装记录，分别验收。实验性 Linux x64 按 [构建依赖](cli/README.md) 准备环境，另需 dpkg-deb 和 file，运行 `bash scripts/build-linux.sh`。该流程检查当前版本的 DEB 和 AppImage，不加入正式更新清单。

For a native Windows MSVC build use `build-windows.ps1`. Its Tauri NSIS installer and the release installer below use different registration keys. Test each separately. For experimental Linux x64 follow the [build prerequisites](cli/README.md), include dpkg-deb and file, then run `bash scripts/build-linux.sh`. It checks the current DEB and AppImage. Linux is outside the signed updater manifest.

## 正式版发布 / Stable releases

1. 同步 package.json、package-lock.json、src-tauri/Cargo.toml、Cargo.lock 和 tauri.conf.json 的稳定版本号，执行前端测试、桌面测试和 Rust 测试，包含 node tests/updates.mjs。更新签名公钥和应用标识需要保持兼容。
2. 按 [构建说明](MUSE-BOARD.md) 构建两个正式平台。macOS 先完成应用签名并验证，再用上方命令打包。tar.gz 顶层只能有 Muse Board.app，ZIP 供手动安装。Windows 提供 NSIS 安装包和完整免安装 ZIP。
3. Windows 交叉编译使用 x86_64-pc-windows-gnullvm，可在临时工程中仅保留 rlib 库类型并启用 tauri/custom-protocol。将 scripts/windows-release.nsi、icon.ico、微软 WebView2 引导安装程序 MicrosoftEdgeWebview2Setup.exe 放到打包目录。payload 子目录内准备 Muse Board.exe、WebView2Loader.dll、LICENSE.txt、DeskBase-LICENSE.txt、MUSE-BOARD.md、`使用说明.txt`（含中英文发布说明）和 scripts/windows/Diagnose.cmd（放在 payload 根目录）。在打包目录运行 `makensis -INPUTCHARSET UTF8 -DVERSION=0.12.2 windows-release.nsi`，替换为实际版本。
4. 将四个产物放入仓库外的同一目录。以下示例用 0.12.2，后续按版本号替换。签名脚本使用本地 Tauri CLI，需先在仓库内安装 npm 依赖。用环境变量 TAURI_SIGNING_PRIVATE_KEY_PATH 指向离线备份过的同一把私钥。通过本地密钥管理工具提供 TAURI_SIGNING_PRIVATE_KEY_PASSWORD，绝不上传私钥、密码或个人应用数据。

~~~text
Muse-Board-0.12.2-macOS-Apple-Silicon.zip
Muse-Board-0.12.2-macOS-Apple-Silicon.app.tar.gz
Muse-Board-0.12.2-Windows-x64-Setup.exe
Muse-Board-0.12.2-Windows-x64.zip
~~~

~~~sh
export MUSE_TEST_RELEASE="$(cd ../release && pwd)"
python3 scripts/sign-release.py "$MUSE_TEST_RELEASE" ../release-notes.md
cargo test --manifest-path src-tauri/Cargo.toml --lib desktop_updater::tests::signed_release_pair -- --ignored
~~~

5. 在 Mac 上运行上面的签名及临时应用安装测试。确认所有测试通过，推送源码和对应的 v 前缀标签。先创建草稿 Release，上传四个产物、updater.json 和 SHA256SUMS.txt。签名已嵌入清单，单独的 .sig 文件无需上传。核对 GitHub 的文件大小和 SHA-256 后公开为 Latest。只推送源码或标签不会触发桌面更新。
6. 验证 [公开清单](https://github.com/kynnzhou/muse-board/releases/latest/download/updater.json)，并在对应版本源码中运行下面的测试。下次发版请在两端从前一正式版试升级，验证重启与数据保留。

~~~sh
cargo test --manifest-path src-tauri/Cargo.toml --lib desktop_updater::tests::live_release_check -- --ignored
~~~
