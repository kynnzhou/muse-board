# Muse Board 协作指南

日常开发从 `dev` 开分支，完成后向 `dev` 提 Pull Request（PR）。默认分支 `main` 保留正式版，提交 PR 时请检查页面左侧的目标分支。

## 第一次参与

接受仓库邀请后，在 GitHub 的 Issues 里认领一项任务。写清负责人、改动范围和可复现的验收步骤。两人要改同一块代码时，先约定文件边界，尤其是 Board.tsx 和 lib.rs。

~~~sh
git clone --branch dev https://github.com/kynnzhou/muse-board.git
cd muse-board
git switch -c fix/windows-startup
npm ci
~~~

上面用 Windows 启动问题举例。每项任务单独开分支，推荐用 `feat/名称`、`fix/名称` 或 `docs/名称`。下一项任务先运行 `git fetch origin`，再用 `git switch -c feat/名称 origin/dev` 从最新代码开始。

## 提交前检查

使用 Node.js 22.18+ 的 22.x 版本。完整桌面环境见[构建说明](MUSE-BOARD.md)。

~~~sh
node --experimental-strip-types --test tests/*.test.mjs
npm run build
git status --short
~~~

- 涉及界面时运行对应的 `node tests/team.mjs`、`node tests/desktop.mjs`、`node tests/shell.mjs` 或 `node tests/updates.mjs`。可用 CHROME_PATH 指定 Chrome 路径。模拟测试和实机结果分开写。
- 涉及 Rust 时运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib`。涉及 Windows 安装和启动时记录系统版本、首次启动、选目录、覆盖升级和账号数据保留结果。未验证的项目请明确标注。
- 只暂存本次改动的文件，使用 `git diff --cached` 核对。公开内容不得包含真实账号、会话、Cookie、令牌、私钥、内网地址、个人工作流或未脱敏的截图。测试使用虚构数据。保留许可证声明。

~~~sh
git commit -m "fix(windows): explain startup failures"
git push -u origin HEAD
~~~

## 审核与发布

1. 从任务分支向 `dev` 提交 PR，说明改动、验证结果、未测项和回退方式。涉及账号隔离、审批权限、更新签名和数据迁移时，要单列影响和回退方法。
2. 协作者的 PR 由 @kynnzhou 审核。GitHub 根据 `.github/CODEOWNERS` 请求审核，代码更新后需要重新批准。协作者可以合并已获批准且检查通过的开发 PR。
3. @kynnzhou 提交的 PR 在必需检查通过并解决审核讨论后，可以由本人直接合并，无需其他人批准。GitHub 如提示需要审核，维护者可在合并时使用管理员的 PR 审核例外。只有仓库管理员有该权限。
4. 所有人都通过 PR 修改 `dev` 和 `main`。必需的前端测试和构建、禁止强推、禁止删除分支的规则对管理员也生效。合并后只清理自己的任务分支。
5. 正式发布由 @kynnzhou 从 `dev` 向 `main` 发起 PR，核对两个平台的验证结果后用 Create a merge commit 合入。版本号、正式标签、签名、更新清单和 GitHub Release 由 @kynnzhou 统一管理。私钥离线保存。开发分支不触发用户更新。详见[发布流程](RELEASING.md)。
