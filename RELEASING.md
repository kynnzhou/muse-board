# 桌面版发布流程

1. 同步 package.json、package-lock.json、src-tauri/Cargo.toml、Cargo.lock 和 tauri.conf.json 的稳定版本号，执行前端测试、桌面测试和 Rust 测试，包含 node tests/updates.mjs。更新签名公钥和应用标识需要保持兼容。
2. 按 [构建说明](MUSE-BOARD.md) 构建两个平台。macOS 先完成应用签名并验证，再从 .app 的父目录打包。tar.gz 顶层只能有 Muse Board.app，在 macOS 上可用 COPYFILE_DISABLE=1 tar -czf 输出文件名 'Muse Board.app'。ZIP 供手动安装。Windows 提供 NSIS 安装包和完整免安装 ZIP。
3. 本次 Windows 使用交叉编译的 x86_64-pc-windows-gnullvm，可在临时工程中仅保留 rlib 库类型并启用 tauri/custom-protocol。将 scripts/windows-release.nsi、icon.ico、微软 WebView2 引导安装程序 MicrosoftEdgeWebview2Setup.exe 放到打包目录。payload 子目录内准备 Muse Board.exe、WebView2Loader.dll、LICENSE.txt、DeskBase-LICENSE.txt、MUSE-BOARD.md 、使用说明.txt 和 scripts/windows/Diagnose.cmd（放在 payload 根目录）。在打包目录运行 makensis -DVERSION=0.12.2 windows-release.nsi，替换为实际版本。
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
cargo test --manifest-path src-tauri/Cargo.toml --lib updater::tests::signed_release_pair -- --ignored
~~~

5. 在 Mac 上运行上面的签名及临时应用安装测试。确认所有测试通过，推送源码和对应的 v 前缀标签。先创建草稿 Release，上传四个产物、updater.json 和 SHA256SUMS.txt。签名已嵌入清单，单独的 .sig 文件无需上传。核对 GitHub 的文件大小和 SHA-256 后公开为 Latest。只推送源码或标签不会触发桌面更新。
6. 验证 [公开清单](https://github.com/kynnzhou/muse-board/releases/latest/download/updater.json)，并在对应版本源码中运行下面的测试。下次发版请在两端从前一正式版试升级，验证重启与数据保留。

~~~sh
cargo test --manifest-path src-tauri/Cargo.toml --lib updater::tests::live_release_check -- --ignored
~~~
