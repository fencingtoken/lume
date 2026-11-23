# Lume

> 为代码与文档留一间安静的阅览室。
> A quiet, read-only reading room for code, docs and AI artifacts.

Lume 是一个 **只读** 的代码查看器与文档浏览器：打开一个文件夹，读它的 Markdown、代码、图片、Notebook 与 Git 变更。不做编辑、不做 Git 写操作、不塞终端和调试器。

## 为什么

AI 写代码的速度已经超过了人读代码的速度。我们缺的不是又一个编辑器，而是一个**看得清结果**的地方：一眼看清改了什么，舒服地读完文档，然后关掉。

## 功能

- **工作区**：多文件夹管理、自动识别 Git、拖拽导入、重启恢复
- **文件树**：懒加载、Git 状态着色、.gitignore 过滤、文件名 fuzzy 搜索、右键菜单
- **代码查看**：CodeMirror 6 只读、语法高亮、折叠、文件内查找、行号锚点、大文件保护、编码探测
- **Markdown**：GFM、Mermaid、KaTeX、GitHub Alerts、代码高亮、相对图片、内部链接、大纲、渲染/源码切换
- **Git 审阅**：状态分组、分栏/统一 Diff、提交历史、提交详情、文件历史、Patch 解析
- **搜索**：Rust 全文检索（正则 / 大小写 / 全词 / 文件过滤）、⌘P 快速打开
- **其他预览**：图片（缩放/平移）、本地 HTML（沙箱）、Jupyter Notebook
- **阅读体验**：四套主题、跟随系统、中英文切换、阅读位置记忆、命令面板、快捷键面板
- **只读安全**：无写入 IPC、Markdown HTML 消毒、HTML 沙箱、自定义 `lume://` 协议仅限已打开的工作区、预览页 `connect-src 'none'`

## 界面

**文档阅读** — 衬线标题、Mermaid、KaTeX、GitHub Alerts、大纲联动、内部链接、阅读位置记忆。

![文档阅读](docs/screenshots/docs.jpg)

**变更审阅** — 分栏 / 统一 Diff、提交历史、提交详情、Patch 解析。

![变更审阅](docs/screenshots/diff.jpg)

**代码查看** — CodeMirror 6 只读、语法高亮、折叠、文件内查找、行号锚点、大文件保护。

![代码查看](docs/screenshots/code.jpg)

**多工作区与欢迎页** — 最近打开、拖拽导入、Git 分支与变更数。

![欢迎页](docs/screenshots/welcome.jpg)

**Notebook** — 单元格、执行数、富文本输出与图片。

![Notebook](docs/screenshots/notebook.jpg)

**本地 HTML 预览** — AI 产出的页面对话框内渲染，iframe sandbox、禁止联网、仅限工作区资源。

![HTML 预览](docs/screenshots/html.jpg)

## 技术栈

Tauri 2 · Rust · React 19 · TypeScript · Vite · Zustand · CodeMirror 6 · markdown-it · Mermaid · KaTeX · highlight.js · libgit2

## 开发

要求：macOS 11+、Node.js 20+、Rust 1.99+（见 rust-toolchain.toml）、Xcode Command Line Tools。

```bash
pnpm install
pnpm tauri dev        # 开发（真实 Tauri 窗口）
pnpm dev              # 纯浏览器 + Mock 数据，便于 UI 调试
pnpm typecheck        # TypeScript 检查
cd src-tauri && cargo test   # Rust 测试
pnpm tauri build      # 打包 .app / .dmg
```

浏览器调试场景：

```
http://127.0.0.1:5183/?scene=docs&theme=ink&lang=zh
```

scene 支持 docs | diff | code | notebook | patch | commit | welcome | search；theme 支持 paper | linen | ink | slate。

## 目录

```
src/
├── app/            # 主题、快捷键
├── features/       # 各功能模块（explorer / viewer / git / search / settings / command）
├── i18n/           # 中英文字典（按域拆分）
├── lib/            # IPC、路径、语言、格式化
├── mock/           # 浏览器 Mock 后端与演示数据
├── store/          # Zustand 应用状态
├── styles/         # 设计令牌与全局样式
├── ui/             # 共享基础组件
src-tauri/
├── src/            # fsx / git / search / state / protocol
└── tauri.conf.json
docs/
├── PRD.md          # 产品需求文档
└── CONTRACT.md     # 工程契约
```

## 文档

- [产品需求文档](docs/PRD.md)
- [工程契约](docs/CONTRACT.md)
- [QA / 真机冒烟清单](docs/QA.md)
- [独立评审 01](docs/REVIEW-01.md) · [独立评审 02](docs/REVIEW-02.md)

## License

MIT
