Lume 0.2.7 is a terminal release: clicking while output is streaming no longer selects a block of text, terminal find follows the buffer and opens from the real toolbar, ⌘A selects the whole buffer again, the active tab stays in view when the tab strip overflows, and Clear returns keyboard focus to the shell.

## Downloads

- `Lume-0.2.7-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.7-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **A click during printing stays a click:** xterm anchored a selection to the buffer row under the pointer. While a command kept printing between press and release, that row scrolled away, so a 1–2 px pointer twitch selected every line printed in between (40 lines after a 1 px move in the mocked PTY, in Chromium and WebKit alike). Moves within a 6 px click slop on the terminal grid are now withheld from xterm; a real drag, double-click word and triple-click line still select, and programs that capture the mouse keep their clicks and real drags.
- **Terminal find opens from the toolbar:** the search button had landed in the desktop-only placeholder, so the real PTY toolbar had no way to open find; it now sits beside Restart/Clear as well as `⌘F`.
- **Find follows the buffer:** new output, Clear, a restart and a reflow now recompute matches while keeping the current match (highlighted without scrolling while output streams). A query with no matches or an invalid regexp drops the old highlight, and closing the last tab closes the card instead of leaving “No matches” over the empty state.
- **Clear forgets the old selection and returns focus:** xterm's selection model survived `clear()`, so `⌘F` could seed the query with text that was no longer on screen; clicking Clear also left keyboard focus on the button (or `<body>` in WebKit), so typing did not reach the shell. Clear now drops the selection and focuses the terminal.
- **`⌘A` selects the whole buffer again:** the macOS custom key handler swallowed every meta chord, including xterm's only meta shortcut. Native copy/paste is unchanged; `⌘C` copies the selection.
- **The active tab stays visible:** the terminal tab strip scrolls once it overflows and has no visible scrollbar; a new or selected tab could land off-screen. The active tab is now scrolled into view on create, click, arrow keys and close.
- **Wide-character matches and links:** `stringIndexToCellColumn` returned the string length instead of the cell count at the end of a full-width row, clipping the last cells of matches and file links on rows with Chinese text or emoji.

---

## 中文

0.2.7 是终端修复版本：命令持续输出时点击不再误选一大段文本，终端查找会跟随缓冲区更新并从真实工具栏打开，⌘A 重新可以全选，标签栏溢出时当前标签保持可见，清屏后键盘焦点回到终端。

## 下载

- `Lume-0.2.7-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.7-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **输出时点击仍然是点击：** xterm 把选区锚定在按下鼠标时指针下的缓冲区行。命令在按下与抬起之间继续打印会让这一行滚走，1–2 像素的手抖就会选中期间打印的所有行（mock PTY 中移动 1 像素即选中 40 行，Chromium 与 WebKit 结果一致）。现在终端文本区按下后 6 像素以内的移动不会交给 xterm；真正的拖选、双击选词、三击选行照常工作，捕获鼠标的程序点击与真实拖动也不受影响。
- **终端查找可以从工具栏打开：** 查找按钮之前只加在了浏览器占位分支里，真实 PTY 工具栏没有入口；现在它和重启/清屏并排，`⌘F` 仍可用。
- **查找跟随缓冲区：** 新输出、清屏、重启和重排现在都会重算匹配并保留当前项（流式输出时只保持高亮、不滚动视图）。没有匹配或非法正则时会撤销旧高亮；关闭最后一个标签时查找卡片一并关闭，不再悬浮显示「没有匹配」。
- **清屏会忘掉旧选区并把焦点还给终端：** `clear()` 之后 xterm 的选区模型仍指向旧文本，`⌘F` 可能把已经不在屏幕上的文字填成查询；点清屏还会把键盘焦点留在按钮上（WebKit 下是 `<body>`），继续打字没有反应。现在清屏会清除选区并聚焦终端。
- **`⌘A` 重新全选整个缓冲区：** macOS 的自定义按键处理把所有 meta 组合都吞掉了，其中包括 xterm 唯一的 meta 快捷键。原生复制/粘贴不受影响，`⌘C` 复制当前选区。
- **当前标签始终可见：** 终端标签栏溢出后会横向滚动且没有可见滚动条，新建或切换的标签可能落在可视区之外。现在新建、点击、方向键切换和关闭时会自动把当前标签滚进视野。
- **宽字符匹配与链接：** `stringIndexToCellColumn` 在含中文/emoji 的满宽行末尾返回了字符串长度而不是单元格列数，导致这类行尾的查找高亮和文件链接最后几格缺失。

