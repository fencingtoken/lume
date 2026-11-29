Lume 0.2.3 is a shell-polish release: tighter chrome, overlay scrollbars in the file tree, updates you can finish from Settings, and a shorter Git review surface.

## Downloads

- `Lume-0.2.3-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.3-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar offers the update in the app.

## What changed

- **Shell, tighter:** title bar 46 → 42px; status bar 22 → 18px with the text measured dead centre (and the terminal drawer no longer pushes it up); icon rail 62 → 44px with 32px buttons, so the 20px icons have less air around them.
- **Overlay scrollbar in the file tree:** the list keeps its full width, so row highlights reach the card edge, and a thin scrollbar fades in on hover or while scrolling (draggable). The native column-taking bar is gone.
- **Changes marker:** the dot on the Git rail button moved to the icon's corner and is drawn at 8px so it reads as a circle.
- **Updates from Settings:** Settings ▸ Privacy can now finish an update — *Update to x.y.z*, download percent with *Cancel*, then *Restart to finish* — with the same error explanations as the status bar.
- **Git review:** the "Viewed x/y · Continue review" row above the change list is gone; per-file viewed checkboxes and ⌥] (next unviewed file) stay, and the palette gains **Clear viewed marks**.
- **Settings sections:** clicking a section in the sidebar keeps that section highlighted instead of jumping to the last one when the list is short.

---

## 中文

0.2.3 是界面打磨版：外壳更紧、文件树换成悬浮滚动条、设置里能直接完成更新、Git 审阅界面更精简。

## 下载

- `Lume-0.2.3-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.3-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里点更新即可。

## 本次改动

- **外壳更紧：** 顶栏 46 → 42px；底栏 22 → 18px，文字实测垂直居中，拉起终端也不会再把它顶高；左侧图标栏 62 → 44px、按钮 40 → 32px，20px 的图标四周留白更少。
- **文件树悬浮滚动条：** 列表保持整宽，行高亮能贴到卡片边缘；滚动条平时隐藏，指针进入或滚动时淡入一条细条，可拖动。
- **变更标记：** 图标栏上 Git 按钮的小圆点移到图标角落，并放大到 8px，看起来是圆点而不是方点。
- **设置里能完成更新：** 设置 → 隐私 现在可以走完整个流程：更新到 x.y.z、显示下载百分比并可以取消、最后「重启以完成更新」，出错提示和状态栏一致。
- **Git 审阅：** 变更列表上方「已看 x/y · 继续审阅」那一行去掉了；每个文件的「标为已看」和 ⌥] 跳到下一个未看文件都保留，命令面板新增「清除已看标记」。
- **设置分区：** 点左侧某一项时高亮会停在该项，不再被滚动监听抢到最后一项。
