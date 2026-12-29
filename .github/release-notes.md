Lume 0.3.1 is a preview and Rust-offload release: ZIP archives now render syntax-highlighted text, structured JSON trees with a raw/tree toggle, 2 MB text previews with accurate size and binary states, copy actions and expand/collapse-all folders; the Git changes panel gains Discard all on Unstaged and Untracked sections and a cross-section Stage all action; Go/Python outlines and diff line statistics now run in the Rust backend; and Windows Python navigation handles native backslash paths correctly.

## Downloads

- `Lume-0.3.1-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.3.1-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **Richer ZIP previews:** `.json` and `.jsonc` entries open in the shared JSON tree with a raw/tree toggle; invalid JSON falls back to raw text with a line/column hint. JSON, YAML and common code entries get lazy highlight.js syntax highlighting, and the text preview limit rises from 512 KB to 2 MB with clear separate states for oversized files and binary entries. The preview header can copy the entry path or content, and the archive list gains expand-all/collapse-all folder controls.
- **Git changes actions:** Unstaged and Untracked section headers now offer Discard all through the existing confirmation dialog: tracked edits are restored while staged content is kept, and untracked files go to the Trash. A new toolbar Stage all action stages every Unstaged and Untracked file in the active commit root in one call and leaves conflicted files to be resolved explicitly. The existing Sync action remains fetch plus safe fast-forward only.
- **Go and Python outlines move to Rust:** new `go_outline` and `py_outline` commands replace the TypeScript outline parsers. The desktop app uses the native Go/Python scanners for the Outline panel, while the browser preview keeps a lightweight generic fallback.
- **Diff line statistics move to Rust:** `GitDiff` responses now carry `additions`/`deletions` computed with the bounded line LCS on the blocking pool, and `fs_diff_stats` provides the same counts for arbitrary file comparison. The diff, story-diff and file-compare views no longer run the LCS on the UI thread.
- **Windows Python navigation fix:** native Windows paths with `\` are now handled in workspace root matching, relative detail paths, package names, typing-path checks and package `__init__` paths, so project files are no longer mistaken for external files in Python navigation.
- **No new runtime dependencies:** preview highlights reuse the existing highlight.js chunk lazily, and all new analysis stays in the bundled Rust/TypeScript code with no LSP or toolchain requirement.

---

## 中文

0.3.1 是预览与 Rust 卸载计算版本：ZIP 压缩包现在支持语法高亮文本、带原文/树形切换的 JSON 树、2 MB 文本预览与更准确的大小/二进制状态、复制路径/内容和全部展开/折叠；Git 变动界面新增未暂存/未跟踪分区的「全部放弃」与跨分区「全部暂存」；Go/Python 大纲和 diff 行统计迁入 Rust 后端；同时修复 Windows 下 Python 导航的原生反斜杠路径处理。

## 下载

- `Lume-0.3.1-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.3.1-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **ZIP 预览更完整：** `.json` / `.jsonc` 条目复用现有 JSON 树，支持「原文 / 树形」切换；无效 JSON 自动回退原文并提示行列。JSON、YAML 和常见代码条目按需使用 highlight.js 语法高亮；文本预览上限从 512 KB 提升到 2 MB，并区分「文件过大」与「二进制条目」等准确状态。预览头可复制条目路径或内容，压缩包列表支持全部展开 / 全部折叠文件夹。
- **Git 变动操作：** 未暂存和未跟踪分区 header 新增「全部放弃」，复用现有确认弹窗：已跟踪修改会恢复、已暂存内容保留，未跟踪文件移到废纸篓。工具栏新增跨分区「全部暂存」，一次暂存当前提交目标仓库的未暂存与未跟踪文件，冲突文件仍需显式解决。现有「同步」仍然只做 fetch + 安全快进。
- **Go/Python 大纲迁入 Rust：** 新增 `go_outline` / `py_outline` 命令，替换 TypeScript 大纲解析器。桌面端大纲面板使用原生 Go/Python 扫描器，浏览器预览保留轻量 generic 回退。
- **Diff 行统计迁入 Rust：** `GitDiff` 响应直接携带在阻塞线程池中用有界行 LCS 计算的 `additions`/`deletions`，`fs_diff_stats` 为任意两个文件的对比提供相同统计。Diff、Story diff 和文件对比视图不再在 UI 线程跑 LCS。
- **Windows Python 导航修复：** 原生 Windows `\` 路径现在正确用于工作区根匹配、相对 detail 路径、包名、typing 路径判断和包的 `__init__` 路径，避免 Windows 上把项目内文件误判为外部文件。
- **没有新增运行时依赖：** 预览高亮继续按需复用现有 highlight.js chunk，新增分析都在内置 Rust/TypeScript 代码中完成，仍然不依赖 LSP 或外部工具链。
