Lume 0.2.5 is a Git-workflow release: commit hooks run as they do in the terminal, the last commit can be amended from the composer, the commit view's file list is resizable, the branch can be synced from the Changes toolbar, and the Changes panel now lists exactly what `git status` lists.

## Downloads

- `Lume-0.2.5-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.5-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **Commit hooks run:** a repository with commit hooks (pre-commit, prepare-commit-msg, commit-msg, post-commit, pre-merge-commit — under `core.hooksPath` or `.git/hooks`) now commits through the git binary, so lint-staged, commitlint and friends behave exactly as in the terminal. A refusing hook stops the commit and its own message is shown. Repositories without hooks keep the in-process commit and still need no git installed.
- **Amend from the composer:** a toggle in the commit box folds the staged changes into the last commit, or just rewords it. It fills the message from HEAD, keeps the original author and parents, and asks before rewriting a commit that is already on the remote branch. Hooks run with `--amend`.
- **Resizable commit file list:** the divider between the file list and the diff in the commit and range-comparison views can be dragged, nudged with the arrow keys and double-clicked to reset; the width is remembered. Same 5px band and hairline as the viewer split.
- **Sync from the Changes toolbar:** fetches the tracked remote and fast-forwards onto it — the safe half of `git pull`. A diverged branch, local changes or untracked files in the way are refused with an explanation instead of merging or forcing. Authentication uses the ssh agent or the https credential helper.
- **Changes lists what `git status` lists:** the workspace ignore patterns (defaults include `build`, `dist`, `target`) were filtering Git rows, so tracked files under those folders were hidden while the command line showed them. `.gitignore` still applies; the ignore patterns now only affect the explorer and search.

---

## 中文

0.2.5 是 Git 工作流版本：提交会像在终端里一样跑钩子，可以在提交框里修订上一次提交，提交详情的文件列表可以拖动调宽，变更工具栏可以直接同步分支，变更面板现在与 `git status` 完全一致。

## 下载

- `Lume-0.2.5-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.5-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **提交会跑钩子：** 仓库有提交钩子（pre-commit、prepare-commit-msg、commit-msg、post-commit、pre-merge-commit，位于 `core.hooksPath` 或 `.git/hooks`）时，改用 git 可执行文件提交，lint-staged、commitlint 等与命令行完全一致；钩子拒绝时提交中止并显示钩子自己的输出。没有钩子的仓库仍走进程内提交，不需要安装 git。
- **在提交框里修订：** 提交框新增「修订」开关，可把暂存改动并入上一次提交，也可只改提交信息。会自动填入上一次提交的信息，保留原作者和父提交；如果该提交已经推送到远端，会先确认再改写。钩子以 `--amend` 运行。
- **提交详情的文件列表可调宽：** 提交详情和范围对比里，文件列表与 diff 之间的分隔线可以拖动、用方向键微调、双击恢复默认，宽度会被记住；外观与主界面分栏线一致。
- **变更工具栏新增「同步」：** 拉取当前分支跟踪的远端并只做快进（`git pull` 中不需要决策的那一半）。分叉、有未提交改动或未跟踪文件挡路时会拒绝并说明，不会自动合并或强制覆盖；认证走 ssh agent 或 https 凭据助手。
- **变更面板与 `git status` 一致：** 工作区的忽略规则（默认含 `build`、`dist`、`target`）之前也过滤了 Git 行，导致这些目录下已跟踪文件的改动命令行看得到、面板看不到。现在 `.gitignore` 仍然生效，忽略规则只影响文件树和搜索。
