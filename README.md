# Lume

[![CI](https://github.com/fencingtoken/lume/actions/workflows/ci.yml/badge.svg)](https://github.com/fencingtoken/lume/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

[English](README.en.md) · 中文

> 为代码与文档留一间安静的阅览室。
> A quiet reading room for code, docs and AI artifacts — text editable, previews read-only.

Lume 是一个代码查看器与文档浏览器：打开一个文件夹，读它的 Markdown、代码、Git 变更、Office 文档、压缩包与媒体。**文本文件可直接编辑并用 ⌘S 保存；图片、PDF、Office、归档与媒体仍是只读预览。** Git 只提供工作区内的暂存/取消暂存/放弃/提交，不做 push、切分支或历史改写；内置终端是唯一其他显式例外（⌘J，你主动打开才会启动 Shell）。编辑与 Git 写入安全见 [docs/EDITING.md](docs/EDITING.md) 与 [docs/GIT.md](docs/GIT.md)。

## 为什么

AI 写代码的速度已经超过了人读代码的速度。我们缺的不是又一个编辑器，而是一个**看得清结果**的地方：一眼看清改了什么，舒服地读完文档，然后关掉。

## 功能

- **工作区**：多文件夹管理、自动识别 Git、拖拽导入、重启恢复
- **打开入口**：与 VS Code 对齐的「打开文件 ⌘⇧O / 打开文件夹 ⌘O / 打开工作区文件 ⌘⌥O」；单文件模式使用独立文件卡片侧栏（相对图片仍可加载）；`.code-workspace` 创建一个真正的多根工作区：每根一个侧栏分区与文件树，统一标签集合，跨根搜索/快速打开/Git，逐根 watcher（模型与限制见 [docs/WORKSPACE.md](docs/WORKSPACE.md)）
- **文件树**：懒加载、高对比 Git 状态徽标（M/A/D/U/R/C 实心徽标 + 目录聚合环）、.gitignore 过滤、文件名 fuzzy 搜索、右键菜单
- **文件操作**：侧栏「+」与右键菜单新建文件/文件夹、重命名、移动到其他文件夹、移到系统废纸篓（可从访达恢复）；重命名/移动会同步已打开标签的路径、标题与阅读位置，删除会关闭其下标签；全部经工作区范围校验，拒绝覆盖、工作区根目录、`.git` 与越界路径（见 [docs/FILES.md](docs/FILES.md)）
- **代码查看与编辑**：CodeMirror 6、语法高亮、折叠、文件内查找、行号锚点、大文件保护、编码探测；默认可编辑，脏标记、⌘S 保存、磁盘冲突提示（重新加载 / 覆盖）
- **Markdown**：GFM、Mermaid、KaTeX、GitHub Alerts、代码高亮、相对图片、内部链接、大纲；渲染预览 + 可编辑源码（编辑/预览切换），窄/宽/通栏三种文档宽度，正文列整体居中，代码块/表格/图表与正文同列，表格可切换自动换行或横向滚动
- **Git 审阅与工作区**：Staged/Changes/Untracked 分组、目录树/平铺视图、文件类型图标 + 紧凑状态徽标、文件与文件夹级暂存/取消暂存/放弃（二次确认）、提交输入框（⌘↵）、分栏/统一 Diff、提交历史、提交详情、文件历史、Patch 解析、复制绝对路径/在 Lume 中打开原文件等右键操作（见 [docs/GIT.md](docs/GIT.md)）
- **搜索**：Rust 全文检索（正则 / 大小写 / 全词 / 文件过滤）、⌘P 快速打开
- **其他预览**：图片（缩放/平移）、本地 HTML（沙箱）、Jupyter Notebook
- **Office / 归档**：PDF（连续页 + 缩放）、DOCX（分页渲染）、PPTX（逐页幻灯片）、XLSX（工作表/格式化只读表格）、ZIP（条目浏览 + 文本/图片预览）
- **媒体**：MP4 / WebM / MOV / MP3 / WAV / FLAC 等只读播放；音频是黑胶转盘界面（播放旋转、暂停冻结）
- **实时刷新**：监听已打开工作区，外部修改后自动刷新文件树/Git/已打开标签；有未保存修改的标签不会被静默重载，而是提示「磁盘上的文件已更改」并可重新加载或覆盖保存
- **终端**：⌘J 打开内置 PTY 终端，Shell 从当前工作区启动（单会话，关闭即销毁）
- **阅读体验**：四套主题、跟随系统、中英文切换、阅读位置记忆、命令面板、快捷键面板
- **设置**：macOS 风格双栏设置，主题/材质透明度/排版/代码/终端/隐私分区，支持搜索与恢复默认
- **文件图标**：按类型定制的字母/物件图标（Office、代码、归档、磁盘镜像、媒体、数据库、字体等），不靠文件名也能识别
- **原生菜单**：macOS 文件/编辑/显示/窗口/帮助随应用语言实时切换；文件菜单包含打开文件…/打开工作区文件…/打开文件夹…/保存（⌘S）/全部保存（⌘⌥S）与刷新工作区
- **上下文菜单**：在代码与 Markdown 内容上右键打开 Lume 自绘菜单（复制/剪切/粘贴/全选/查找/跳转/复制路径/复制相对路径/访达显示/默认应用打开），不再弹出 WebView 原生菜单（查询、翻译、拼写等），中英文跟随界面
- **动效**：文件树展开/折叠、标签页、侧边栏、抽屉与微交互；支持减少动效
- **写入安全**：`fs_write` 仅限已注册工作区内的已有 UTF-8 文本文件（8 MiB 上限、临时文件 + rename 原子替换、保留权限、mtime 冲突检测）；Git 写命令（`git_stage` / `git_unstage` / `git_discard` / `git_commit`）同样只接受已注册工作区的相对路径，拒绝 `..`、绝对路径与 `.git`，unstage 只改索引、discard 只恢复跟踪文件或删除用户确认的未跟踪文件、commit 使用仓库/全局 git 身份；另有 Markdown HTML 消毒、HTML 沙箱、自定义 `lume://` 协议仅限已打开的工作区、预览页 `connect-src 'none'`

## 界面

**文档阅读** — 衬线标题、Mermaid、KaTeX、GitHub Alerts、大纲联动、内部链接、阅读位置记忆。

![文档阅读](docs/screenshots/docs.jpg)

**变更审阅** — 分栏 / 统一 Diff、提交历史、提交详情、Patch 解析。

![变更审阅](docs/screenshots/diff.jpg)

**代码查看与编辑** — CodeMirror 6、语法高亮、折叠、文件内查找、行号锚点、大文件保护；文本默认可编辑，⌘S 保存。

![代码查看](docs/screenshots/code.jpg)

**多根工作区** — 一个工作区包含多个文件夹：逐根分区与分支、统一标签、跨根搜索与 Git。

![多根工作区](docs/screenshots/multiroot.jpg)

**多工作区与欢迎页** — 最近打开、拖拽导入、Git 分支与变更数。

![欢迎页](docs/screenshots/welcome.jpg)

**Notebook** — 单元格、执行数、富文本输出与图片。

![Notebook](docs/screenshots/notebook.jpg)

**本地 HTML 预览** — AI 产出的页面对话框内渲染，iframe sandbox、禁止联网、仅限工作区资源。

![HTML 预览](docs/screenshots/html.jpg)

**PDF / Word** — pdf.js 只读连续页、DOCX 分页渲染，缩放与外链打开。

![PDF](docs/screenshots/pdf.jpg)

![Word](docs/screenshots/docx.jpg)

**PPTX / 表格 / ZIP** — 逐页幻灯片；XLSX 工作表只读表格；压缩包条目浏览与内嵌文本/图片预览。

![PPTX](docs/screenshots/pptx.jpg)

![XLSX](docs/screenshots/xlsx.jpg)

![ZIP](docs/screenshots/zip.jpg)

**视频 / 音频** — 视频本地播放；音频黑胶转盘、播放旋转、自绘控制条。

![视频](docs/screenshots/video.jpg)

![音频](docs/screenshots/audio.jpg)

**设置** — 双栏分类、设置搜索、材质透明度、终端高度与恢复默认。

![设置](docs/screenshots/settings.jpg)

## 技术栈

Tauri 2 · Rust · React 19 · TypeScript · Vite · Zustand · CodeMirror 6 · markdown-it · Mermaid · KaTeX · highlight.js · libgit2 · pdf.js · docx-preview · pptx-preview · JSZip · xterm.js · portable-pty · notify · trash

## 下载

从 [Releases](https://github.com/fencingtoken/lume/releases) 下载 DMG。只支持 Apple 芯片（M1 及以后）的 Mac，macOS 11 及以上，不支持 Intel 芯片。安装包没有签名和公证，首次打开的放行方法见 Release 说明。

Windows（x64）版是预览：Release 里的 `Lume-<版本>-x64-setup.exe` 安装包**只在 GitHub Actions 的 windows-latest 上编译、跑过 Rust 单测、跑过真实 Windows 渲染的 e2e、并静默安装验证过安装包，但还没有人在真机上用过**。安装包没有签名，SmartScreen 会拦下，放行方法见 Release 说明。功能上与 macOS 尽量对齐：系统文件剪贴板（在资源管理器里复制文件或截图粘贴进 Lume、把文件复制给资源管理器）、安装时附带并加入 PATH 的 `lume` 命令、约 90 种扩展名的文件关联（"打开方式"）、自绘标题栏（无原生菜单栏，菜单命令都在命令面板里）。仍有的差异（文件夹不关联、贴边缩放等窗口细节未人工验证）与真机验收步骤见 [docs/RELEASE.md](docs/RELEASE.md#windows)。

## 开发

要求：macOS 11+、Node.js 24、pnpm（版本见 package.json 的 packageManager）、Rust（见 rust-toolchain.toml）、Xcode Command Line Tools。

```bash
pnpm install
pnpm tauri dev        # 开发（真实 Tauri 窗口）
pnpm dev              # 纯浏览器 + Mock 数据，便于 UI 调试
pnpm typecheck        # TypeScript 检查
pnpm check:structure  # 目录边界与动效 token 检查
pnpm test:unit        # 单元测试（含 IPC 契约测试）
cd src-tauri && cargo test --lib   # Rust 测试
LUME_E2E_TIER=fast node tests/e2e/run-all.mjs e2e-git-read   # 按脚本名跑相关 e2e（fast 档）
LUME_E2E_TIER=full node tests/e2e/run-all.mjs                # 全量 e2e，数分钟
pnpm build:app        # 打包 .app
```

e2e 的三档（fast / full / release）与等待工具见 [tests/e2e/README.md](tests/e2e/README.md)，贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

浏览器调试场景：

```
http://127.0.0.1:5183/?scene=docs&theme=ink&lang=zh
```

scene 支持 docs | diff | code | notebook | patch | commit | welcome | search | html | pdf | docx | pptx | zip | video | audio；theme 支持 paper | linen | ink | slate。

## 目录

```text
src/
├── app/                # 应用入口、布局壳、主题、快捷键
│   └── layout/         # TitleBar / ActivityRail / Sidebar / StatusBar
├── features/           # 按领域划分，互不越级依赖
│   ├── explorer/       # 文件树、筛选、拖放、Git 状态
│   ├── workspace/      # 工作区切换、欢迎页
│   ├── file-ops/       # 新建/重命名/移动/废纸篓
│   ├── git/            # 变更、Diff、历史、提交、分支切换
│   ├── search/         # 全文搜索、快速打开
│   ├── command/        # 命令面板与命令注册
│   ├── tabs/           # 标签栏与关闭动效
│   ├── terminal/       # 内置 PTY
│   ├── settings/       # 设置与快捷键
│   ├── outline/         # 文档大纲
│   └── viewer/         # 按格式拆分：code / markdown / html / image /
│                       # media / notebook / pdf / docx / pptx / xlsx / zip
├── ui/                 # 无业务依赖的基础控件
├── hooks/              # 可复用 React hooks（动效、视图过渡）
├── lib/                # 无 React 的适配层（IPC、路径、语言、格式化）
├── i18n/               # 中英文字典（按域拆分）
├── mock/               # 浏览器 Mock 后端与演示数据
├── store/              # Zustand 应用状态
├── styles/             # 设计令牌与全局样式
├── assets/             # 静态资源
├── types.ts            # 跨域类型入口（按领域拆在 types/ 下）
└── types/
tests/
└── e2e/                # Playwright 流程测试（含动效帧检查 e2e-motion-check.mjs）
scripts/
├── assets/             # 图标 / 演示素材生成
├── dev/                # 截图辅助
└── build-app-fast.sh
src-tauri/
├── src/                # fsx / git / search / state / terminal / protocol
└── tauri.conf.json
docs/
├── ARCHITECTURE.md     # 目录契约、依赖方向、命名规范
├── PRD.md              # 产品需求文档
└── CONTRACT.md         # 工程契约
```

## 文档

- [架构与目录规范](docs/ARCHITECTURE.md)
- [构建、安装与分发](docs/RELEASE.md)
- [产品需求文档](docs/PRD.md)
- [工程契约](docs/CONTRACT.md)
- [QA / 真机冒烟清单](docs/QA.md)
- [独立评审 01](docs/REVIEW-01.md) · [独立评审 02](docs/REVIEW-02.md) · [性能与回归评审 03](docs/REVIEW-03.md)
- [终端说明](docs/TERMINAL.md) · [图标系统](docs/ICONS.md) · [动效规范](docs/MOTION.md)
- [编辑与保存](docs/EDITING.md) · [实时刷新](docs/WATCH.md) · [媒体预览](docs/MEDIA.md) · [工作区模型（多根工作区）](docs/WORKSPACE.md)

## License

[Apache License 2.0](LICENSE)。第三方图标与素材的授权见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
