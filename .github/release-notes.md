Lume 0.2.9 is a navigation and startup release: Python navigation now runs entirely in Rust with `.pyi` stub support, TS/JS navigation understands `Pick`/`Omit`, UMD namespaces and the right global declaration order, startup warms viewers in small idle slices and renders Mermaid diagrams only near the viewport, the first click on an inactive window works, and theme switching uses a gentle colour transition across the shell and main card frame.

## Downloads

- `Lume-0.2.9-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.9-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **Python navigation moved to Rust:** current-document scope/type analysis and definition/hover resolution no longer run in TypeScript. Rust now supports `.pyi` stubs, `__init__.pyi` packages and namespace packages, while definition/hover run on the blocking pool; the legacy TS resolver and its IPC commands are gone.
- **Better TS/JS resolution:** `Pick<T, K>` and `Omit<T, K>` filter members correctly, `lib.*.d.ts` declarations take priority over `@types` and project declarations (so DOM members resolve), and UMD `export as namespace` plus `export =` namespaces resolve `React.*` types and values without an explicit import.
- **Startup stays out of the way:** viewer chunks warm one per idle slice after a 1.5s settle delay and pause while tabs or workspaces change; Markdown and Notebook are only warmed when already open or restored. Mermaid/elk load when a diagram approaches the viewport, keeping offscreen diagrams off the startup path.
- **First click works on an inactive window:** macOS `acceptFirstMouse` is enabled, so the workspace switcher, branch switcher and other buttons act on the first click after switching back to Lume.
- **UI polish:** material blur values are unified into tokens with glass edge highlights, menus and tooltips grow from their trigger, the title-bar workspace switcher is optically centred at 110% interface zoom, and theme switches cross-fade chrome, surfaces and the main card frame over 280ms while leaving reading text colours stable and remaining interruptible on rapid switches.

---

## 中文

0.2.9 是代码导航与启动体验版本：Python 导航完整迁入 Rust 并支持 `.pyi` 存根，TS/JS 导航支持 `Pick`/`Omit`、UMD 命名空间与正确的全局声明优先级；启动后按空闲分片预热 viewer，Mermaid 图表近视口才加载；窗口未激活时的第一次点击直接生效；主题切换改为外壳与主卡片外框的柔和颜色过渡。

## 下载

- `Lume-0.2.9-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.9-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **Python 导航迁入 Rust：** 当前文档的作用域/类型分析与 definition/hover 解析不再跑在 TypeScript；Rust 支持 `.pyi` 存根、`__init__.pyi` 包与命名空间包，definition/hover 在阻塞线程池执行；旧 TS 解析器及其 IPC 命令已删除。
- **TS/JS 解析增强：** `Pick<T, K>` / `Omit<T, K>` 正确过滤成员，`lib.*.d.ts` 优先于 `@types` 和项目声明（DOM 成员可解析），UMD `export as namespace` 与 `export =` 命名空间让未显式 import React 的 `React.*` 类型和值也能跳转。
- **启动更安静：** viewer chunk 在启动稳定 1.5s 后按空闲分片逐个预热，标签或工作区变化时暂停；Markdown/Notebook 仅在已打开或恢复时预热。Mermaid/elk 改为图表接近视口才加载，离屏图表不再进入启动路径。
- **非激活窗口首次点击生效：** macOS 开启 `acceptFirstMouse`，切回 Lume 后第一次点击工作区切换、分支切换等按钮即可生效。
- **界面打磨：** 材质模糊值收敛为统一 token 并加入玻璃边缘高光；菜单和 tooltip 从触发点方向展开；110% 界面缩放下顶栏工作区按钮光学居中；主题切换以 280ms 颜色过渡覆盖外壳、表面与主内容卡片外框，正文文字颜色保持稳定，连续切换可中断重定向。
