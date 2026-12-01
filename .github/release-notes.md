Lume 0.2.4 is a reading-polish release: Markdown tables laid out to be as short as possible, joined change bars in the gutter, an outline panel that slides in beside the document, and two fixes for stray window zooms and a flickering audio layout.

## Downloads

- `Lume-0.2.4-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.4-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **Shorter Markdown tables:** column widths are now chosen so the table needs as few lines as possible, instead of the browser's default split. A sample four-column table at 720px drops from 375 to 309px. The new layout is kept only when the table really gets shorter and nothing overflows. Tables with images, code blocks, math or merged cells keep the default layout. It costs about 1–2 ms per table.
- **Joined change bars:** Git and edit markers of the same kind on consecutive lines draw as one continuous bar; deleted-line markers stay separate.
- **Outline panel beside the document:** opening or closing the outline slides the panel in next to the document card instead of over it, so text never shows through the translucent panel.
- **No stray zoom:** a fast double-click on a title-bar button (such as the outline toggle) no longer zooms the window.
- **Audio player:** at pane widths around 650px the player no longer flips between the compact and regular layout.

---

## 中文

0.2.4 是阅读体验打磨版：Markdown 表格按"最矮"排版，行号旁的变动线可以连成一条，大纲面板改为从文档旁边滑入，另外修了标题栏误触缩放和音频布局抖动两个问题。

## 下载

- `Lume-0.2.4-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.4-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **Markdown 表格更矮：** 按"让整张表占用行数最少"来分配列宽，不再用浏览器默认的分法。示例中的四列表格在 720px 宽时从 375px 降到 309px。只有确实变矮、且没有内容溢出时才采用新排版；含图片、代码块、公式或合并单元格的表格保持原样。每张表开销约 1–2 ms。
- **变动线连成一条：** 相邻行同类的 Git 变动线和编辑标记会连成一整条；删除标记仍单独显示。
- **大纲面板从文档旁滑入：** 打开或关闭大纲时，面板在文档卡片旁边滑动，不再盖住文档，半透明面板后面不会透出正文。
- **不再误触缩放：** 快速双击标题栏上的按钮（比如大纲开关）不会再让窗口缩放。
- **音频播放器：** 面板宽度在 650px 左右时，播放器不会再在紧凑布局和常规布局之间来回跳。
