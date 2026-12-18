Lume 0.2.6 is a correctness release: it fixes the Git amend and sync paths, makes native menu commands reach the app, protects unsaved edits during saves and workspace removal, and repairs stale story diffs, Quick Open symbols and XLSX sheets past the row cap.

## Downloads

- `Lume-0.2.6-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.6-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **Amend asks at the right time:** the “already on the remote” check was reading the comparison backwards. A local commit on top of a pushed one was refused, while amending a published tip could skip the confirmation. Both directions are fixed.
- **Amend cannot land on the wrong repository:** arming Amend for one root and then switching the commit root (or workspace) now disarms it and clears the prefilled message instead of rewriting the other repository's HEAD.
- **Sync signs in with the configured helper:** HTTPS remotes without a `user@` in the URL now use the credential helper (including repository-local `credential.helper` entries), instead of failing authentication. Sync also shares the single-write guard with commit/stage/discard, so the two cannot run over each other.
- **Hooks run in linked worktrees:** commit hooks live in the shared common hooks directory; a commit made in a linked worktree now goes through the git binary and runs them like the terminal does.
- **Native menu commands work:** Reopen Closed Tab, Toggle Terminal, Go Back and Go Forward are forwarded to the app, so their menu items and shortcuts no longer do nothing on macOS.
- **Edits typed during a save stay dirty:** if the editor changed while a save was in flight, the tab keeps its dirty dot, draft and save protection; the newer text is not marked as saved. The save baseline still advances so the next save does not conflict with Lume's own write.
- **Unsaved edits are confirmed before closing a workspace:** removing a workspace, removing a root or reloading a `.code-workspace` now asks about dirty tabs before dropping them, like closing a tab does. Adding a folder while another workspace is open also selects the new workspace's own active tab.
- **Story diffs stay in step:** range story cards reload when the comparison mode or revisions change, and working-tree story cards reload after stage/discard/commit or when one of their files changes, instead of keeping the first diff they loaded.
- **Quick Open `#symbol` waits for its own results:** rows from the previous query can no longer be opened by Enter while the new search is still running.
- **XLSX reports rows past 2000:** the viewer still parses the first 2000 rows, but reads the sheet's true extent, says how many rows exist and how many are shown, and a sheet whose data starts after row 2000 shows an explanation with “Open in default app” instead of “empty sheet”.
- **Blame on a cached tab is measured when shown:** a hidden cached tab no longer collapses its blame gutter to a sliver until reopened.

---

## 中文

0.2.6 是一次正确性修复版本：修正 Git 修订与同步的判定、让原生菜单命令真正生效、保护保存和移除工作区时未保存的编辑，并修复 Story diff 过期、快速打开符号串结果、XLSX 超过 2000 行的显示问题。

## 下载

- `Lume-0.2.6-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.6-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **修订在正确的时候确认：** 「该提交是否已推送到远端」的比较方向写反了：在已推送提交上新增的本地提交会被拒绝，而修订已推送的提交反而可能跳过确认。两个方向都已修正。
- **修订不会落到别的仓库：** 在一个根上开启修订后切换提交根（或工作区），现在会解除修订并清空预填信息，不会再拿上一个根的消息改写另一个仓库的 HEAD。
- **同步会用配置的凭据助手：** URL 里没有 `user@` 的 HTTPS 远端现在会调用 credential helper（包括仓库本地的 `credential.helper`），不再直接认证失败。同步也与提交、暂存、丢弃共用同一把写入保护，不会互相覆盖。
- **链接 worktree 里也会跑钩子：** 提交钩子放在共享的公共钩子目录；在链接的 worktree 里提交现在会像终端一样走 git 可执行文件并运行钩子。
- **原生菜单命令生效：** 「重新打开关闭的标签」「切换终端」「后退」「前进」现在会转发给应用，macOS 上点菜单或按快捷键不再没反应。
- **保存过程中继续输入仍保持未保存：** 保存进行时编辑器内容又变了的话，标签会保持未保存圆点、草稿和关闭保护，新输入不会被标成已保存；保存基线仍会更新，下一次保存不会和 Lume 自己的写入冲突。
- **关闭工作区前确认未保存的编辑：** 移除工作区、移除根或重载 `.code-workspace` 时，现在会像关闭标签一样先询问未保存的标签。在已有工作区时添加文件夹，也会选中新工作区自己的标签。
- **Story diff 不再显示旧内容：** 范围对比切换模式或刷新后，卡片会重新加载 diff；工作区 Story 视图在暂存、丢弃、提交或相关文件变化后也会刷新，而不是一直保留第一次加载的 diff。
- **快速打开 `#symbol` 只打开本轮结果：** 新查询还在搜索时按 Enter，不会再打开上一个查询的符号。
- **XLSX 超过 2000 行的显示：** 仍只解析前 2000 行，但会读取工作表的真实范围，说明共有多少行、显示了多少行；数据从 2000 行之后才开始的工作表会给出说明和「用默认应用打开」，不再显示成「空表」。
- **缓存的标签页重新显示时重新测量 blame：** 隐藏的缓存标签页不再把 blame 侧栏压成一条细缝，直到重新打开才恢复。
