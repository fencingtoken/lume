Lume 0.2.8 is a worktree release: the branch switcher now lists every worktree of the repository with its own branch, path and uncommitted-changes dot, a branch checked out elsewhere opens that worktree instead of failing, and the list follows external `git worktree` changes while the popover stays open. Linked worktrees read the shared `.git/info/exclude` and refresh from shared Git metadata, recent branches are shared across a repository's worktrees, and the dirty checks behind the popover run in parallel and are cached per worktree behind watcher invalidation.

## Downloads

- `Lume-0.2.8-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.8-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **Worktrees in the branch switcher:** a repository with linked worktrees gets a Worktrees section above Recent/Local. Each row shows the folder name, its branch (or detached HEAD), the compacted path and which checkout is current; clicking a row or pressing Enter opens it as a folder workspace (an already open worktree is selected instead). Worktrees are searchable by name, path or branch. Single-checkout repositories look unchanged.
- **Dirty markers are per worktree:** a checkout with staged, unstaged or untracked changes shows the same small amber dot as a dirty folder workspace, with a tooltip; other worktrees stay clean, and staging or committing clears the dot on the next refresh.
- **Branches checked out elsewhere open that worktree:** a local branch occupied by another worktree shows “Open worktree <name>” with a chevron instead of the compare button; clicking it opens that checkout instead of sending a checkout Git would refuse.
- **The popover follows the repository while open:** it silently re-reads `git_branches` when a watcher batch, a Lume write or the refresh button lands, keeping rows mounted, search focus and expanded remote rows. Worktrees added, removed or made dirty by another program appear without closing and reopening; an in-flight older request cannot overwrite a newer one. `.git/worktrees/...` events now surface as a Git refresh marker, and a linked worktree's watcher also watches the shared common git dir.
- **Shared `.git/info/exclude` in linked worktrees:** the file tree, index, text search and watcher resolve a worktree's `gitdir:` file through its `commondir`, so an exclude rule written once in the main repository applies to every worktree (and to a workspace opened on a subfolder). Editing the shared exclude refreshes Git and invalidates the parsed rules.
- **Recent branches belong to the repository:** a switch in any worktree updates one list keyed by the main worktree path, so the previous branch is one click away in every checkout. Lists older builds keyed by checkout path are merged and migrated on the next switch.
- **Dirty checks run in parallel and are cached:** the status walks for all worktrees run on up to four worker threads, and a watched checkout's dirty flag is reused until its index, HEAD or ignore-rule metadata changes, its watcher reports a path inside it, Lume runs a Git write command or saves a file, or 60 seconds pass. A linked worktree's own index event re-walks only that row; shared refs/config/exclude changes re-walk the repository's rows; worktrees not covered by a watcher are always walked fresh. A repeat listing of a 9-worktree repository does no status walks at all, and one changed worktree costs one walk instead of nine.

---

## 中文

0.2.8 是工作树版本：分支切换弹层现在会列出仓库的每个工作树及其分支、路径和未提交变更圆点，在别的工作树检出的分支点击后会直接打开那个工作树，弹层打开期间也会跟随外部 `git worktree` 变化刷新。linked 工作树共用主仓库的 `.git/info/exclude` 并响应共享 Git 元数据刷新，最近分支在同一仓库的工作树之间共享，弹层背后的 dirty 检查改为并行执行并按工作树缓存、由 watcher 精确失效。

## 下载

- `Lume-0.2.8-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.8-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **分支切换弹层里的工作树：** 仓库有 linked 工作树时，Recent/Local 上方会出现「工作树」分区。每行显示目录名、所在分支（或 detached HEAD）、紧凑路径和当前标记；点击一行或按回车会把它作为文件夹工作区打开（已打开的工作树则直接切过去）。工作树可以按名称、路径或分支搜索。只有单个 checkout 的仓库保持原样。
- **每个工作树各自的 dirty 圆点：** 有暂存、未暂存或未跟踪变更的工作树，会在 Current 标记前显示和脏文件夹工作区一样的小琥珀色圆点并带提示；其它工作树不受影响，暂存或提交后下一次刷新圆点消失。
- **在别的工作树检出的分支会打开那个工作树：** 已被其它工作树占用的本地分支，行内显示「打开工作树 <名称>」和箭头，而不是比较按钮；点击会打开对应 checkout，不再发送 Git 会拒绝的检出。
- **弹层打开时跟随仓库变化：** watcher 批次、Lume 自己的写入或刷新按钮到来时，弹层会静默重读 `git_branches`，保持行不卸载、搜索焦点和已展开的远程分支。其它程序新增、删除或弄脏的工作树会直接出现，不必关掉重开；更早发出但更晚返回的请求不会覆盖新结果。`.git/worktrees/...` 事件现在会作为 Git 刷新标记出现，linked 工作树的 watcher 也会监听共享的 common git 目录。
- **linked 工作树共用 `.git/info/exclude`：** 文件树、索引、文本搜索和 watcher 会沿着 `gitdir:` 文件和 `commondir` 找到共享的 exclude 文件，在主仓库里写一次的规则对每个工作树都生效（工作区开在子目录时也生效）。修改共享 exclude 会刷新 Git 并让已解析的规则失效。
- **最近分支属于整个仓库：** 在任意工作树切换分支都会更新同一份以主工作树路径为键的列表，所以在每个 checkout 里上一个分支都只差一次点击。旧版本按 checkout 路径保存的列表会在下次切换时合并并迁移。
- **dirty 检查并行并带缓存：** 所有工作树的 status 遍历最多跑在 4 个工作线程上；被 watcher 覆盖的 checkout 会复用上次的 dirty 标志，直到 index、HEAD 或 ignore 规则等元数据变化、watcher 报告了它内部路径、Lume 执行了 Git 写命令或保存了文件、或者超过 60 秒。linked 工作树自己的 index 事件只重扫那一行；共享 refs/config/exclude 变化会重扫该仓库的各行；没有被 watcher 覆盖的工作树始终重新遍历。9 个工作树的仓库重复打开弹层不再执行任何 status 遍历，单个工作树变化时只重扫一个而不是九个。
