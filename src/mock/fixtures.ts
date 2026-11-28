import type { FileContent, Workspace } from "@/types";

export interface MockFile {
  path: string;
  content?: string;
  kind?: "image" | "binary";
}

export const MOCK_WORKSPACES: Workspace[] = [
  {
    id: "/Users/demo/atlas",
    name: "atlas",
    path: "/Users/demo/atlas",
    isGit: true,
    gitBranch: "feat/lume-v1",
    gitRoot: "/Users/demo/atlas",
    addedAt: Date.now() - 1000 * 60 * 60 * 26,
    lastOpenedAt: Date.now() - 1000 * 60 * 3,
    ignore: [],
  },
  {
    id: "/Users/demo/field-notes",
    name: "field-notes",
    path: "/Users/demo/field-notes",
    isGit: false,
    gitBranch: null,
    gitRoot: null,
    addedAt: Date.now() - 1000 * 60 * 60 * 72,
    lastOpenedAt: Date.now() - 1000 * 60 * 60 * 24,
    ignore: [],
  },
  {
    id: "/Users/demo/research",
    name: "research",
    path: "/Users/demo/research",
    isGit: true,
    gitBranch: "notes-v2",
    gitRoot: "/Users/demo/research",
    addedAt: Date.now() - 1000 * 60 * 60 * 48,
    lastOpenedAt: Date.now() - 1000 * 60 * 60 * 8,
    ignore: [],
  },
];

/** Id of the mock `.code-workspace` group used by the `?scene=multiroot` fixture. */
export const MOCK_GROUP_ID = "workspace:/Users/demo/lume.code-workspace";

/**
 * A hydrated multi-root group with three roots. Used by `?scene=multiroot` and
 * by the multi-root browser e2e suite (hydration restores it from this shape).
 */
export const MOCK_MULTIROOT_GROUP: Workspace = {
  id: MOCK_GROUP_ID,
  name: "lume.code-workspace",
  path: "/Users/demo/atlas",
  isGit: true,
  gitBranch: "feat/lume-v1",
  gitRoot: "/Users/demo/atlas",
  addedAt: Date.now() - 1000 * 60 * 60 * 26,
  lastOpenedAt: Date.now() - 1000 * 60 * 2,
  ignore: [],
  kind: "workspace",
  specPath: "/Users/demo/lume.code-workspace",
  available: true,
  roots: [
    {
      id: "/Users/demo/atlas",
      path: "/Users/demo/atlas",
      name: "atlas",
      isGit: true,
      gitBranch: "feat/lume-v1",
      gitRoot: "/Users/demo/atlas",
      available: true,
    },
    {
      id: "/Users/demo/field-notes",
      path: "/Users/demo/field-notes",
      name: "field-notes",
      isGit: false,
      gitBranch: null,
      gitRoot: null,
      available: true,
    },
    {
      id: "/Users/demo/research",
      path: "/Users/demo/research",
      name: "research",
      isGit: true,
      gitBranch: "notes-v2",
      gitRoot: "/Users/demo/research",
      available: true,
    },
  ],
};

export const MOCK_ATLAS_FILES: MockFile[] = [
  {
    "path": "README.md",
    "content": "# Lume\n\n> 为代码与文档留一间安静的阅览室。Lume 只做一件事：**让你专注地读 AI 和团队刚产出的东西**。\n\n![Lume](../assets/lume-cover.png)\n\n## 为什么是「只读」\n\nAI 写代码的速度已经超过了人读代码的速度。我们缺的不是又一个编辑器，而是一个**看得清结果**的地方：\n\n- **代码变更**：一眼看清 AI 改了什么，而不是在 1000 行 diff 里游泳\n- **文档产出**：Markdown、Mermaid、公式、图片，所见即所得\n- **零噪音**：默认只读，不会手滑改掉一行代码\n\n> [!NOTE]\n> 只读不是能力缺失，是产品态度。Lume 是**审阅面**，不是生产工具。\n\n> [!TIP]\n> 把项目文件夹拖进窗口即可添加工作区，Git 仓库会自动识别。\n\n## 一次阅读动线\n\n```mermaid\nflowchart LR\n  A[打开工作区] --> B[文件树 / 快速打开]\n  B --> C{文件类型}\n  C -->|Markdown| D[文档渲染 + 大纲]\n  C -->|代码| E[只读代码视图]\n  C -->|变更| F[Diff 审阅]\n  D --> G[读完，关掉]\n  E --> G\n  F --> G\n```\n\n## 核心能力\n\n| 能力 | 说明 | 状态 |\n| --- | --- | --- |\n| 工作区 | 多文件夹独立管理，自动识别 Git | 已实现 |\n| Markdown | GFM、Mermaid、KaTeX、GitHub Alerts | 已实现 |\n| 代码查看 | CodeMirror 6、只读、行号锚点 | 已实现 |\n| Git 审阅 | 状态、Diff、提交历史、文件历史 | 已实现 |\n| 全文搜索 | Rust 侧遍历，支持正则与过滤 | 已实现 |\n| 主题 | 4 套主题，跟随系统 | 已实现 |\n\n## 一点数学\n\n行内公式 $E = mc^2$，以及独立公式：\n\n$$\n\\text{阅读效率} = \\frac{\\text{被理解的信息}}{\\text{消耗的注意力}}\n$$\n\n## 待办\n\n- [x] 工作区与标签页\n- [x] Markdown / Mermaid / 公式\n- [ ] 更多语言的语法高亮\n- [ ] Windows 版本\n- [ ] 文档与代码的同屏对照\n\n## 目录结构\n\n```text\nlume/\n├── src/              # React 前端\n├── src-tauri/        # Rust 核心\n└── docs/             # 你现在读到的文档\n```\n\n继续阅读：[架构说明](./docs/architecture.md) · [快速开始](./docs/guide/getting-started.md)\n\n---\n\nFootnote 示例[^1]。\n\n[^1]: Lume 的图标是一弯月亮，因为它只负责照亮，不负责书写。"
  },
  {
    "path": "CHANGELOG.md",
    "content": "# Changelog\n\n## 0.1.0\n\n### Added\n\n- Multi-workspace reader with automatic Git detection\n- Markdown rendering: GFM, Mermaid, KaTeX, alerts, footnotes, task lists\n- Read-only CodeMirror viewer with line anchors, folding and in-file search\n- Git status, working-tree diff, commit history and per-file history\n- Full-text search powered by Rust (`ignore` + `regex`)\n- Four themes, system theme following, Chinese and English UI\n- Command palette, quick open, persisted sessions\n\n### Notes\n\n- Everything is read-only by design."
  },
  {
    "path": "docs/architecture.md",
    "content": "# Architecture\n\nLume is intentionally small. A Rust core owns the filesystem, Git and search; a React shell owns reading.\n\n## The shape of things\n\n```mermaid\nflowchart TB\n  subgraph WebView\n    UI[React 19 + Zustand]\n    CM[CodeMirror 6]\n    MD[markdown-it + Mermaid + KaTeX]\n  end\n  subgraph Rust\n    IPC[Tauri commands]\n    FS[fsx / encoding]\n    GIT[libgit2]\n    SEARCH[ignore + regex]\n  end\n  UI -->|invoke| IPC\n  IPC --> FS\n  IPC --> GIT\n  IPC --> SEARCH\n  UI --> CM\n  UI --> MD\n```\n\n## Design rules\n\n1. **Read-only by construction.** No write commands exist in the IPC surface.\n2. **Rust never renders.** It returns bytes and structured data; the WebView decides how to present them.\n3. **One workspace, one Git repository.** A workspace can live inside a larger repo; Git status is scoped to the workspace.\n4. **Local-first.** No telemetry, no network calls. State lives in `~/Library/Application Support/com.lume.reader/state.json`.\n\n## Command surface\n\n```rust\n#[tauri::command]\nfn fs_read_file(path: String) -> Result<FileContent, String> { /* ... */ }\n\n#[tauri::command]\nfn git_worktree_diff(workspace_path: String, rel_path: String) -> Result<GitDiff, String> {\n    // old blob vs working tree, decoded as UTF-8 lossy\n}\n```\n\n## Performance notes\n\n| Concern | Strategy |\n| --- | --- |\n| Huge files | Read 512 KB, flag `truncated`, show a banner |\n| Full-text search | `ignore` walker + compiled regex, capped at 500 hits |\n| Diff rendering | CodeMirror merge view, lazy content fetch per file |\n| Tree rendering | Lazy directory expansion, virtualized sections |\n\n> [!IMPORTANT]\n> The frontend has no filesystem access. Every byte comes through a Tauri command or the `lume://` protocol.\n\n## Why not Monaco?\n\nMonaco is an editor first. Lume needs a **reader**: faster cold start, lower memory, a smaller API. CodeMirror 6 gives us read-only documents, syntax highlighting, folding and search in ~200 KB."
  },
  {
    "path": "docs/product-notes.md",
    "content": "# 产品笔记 · 第 7 稿\n\n## 这周我们决定不做什么\n\n- 不做编辑。只要有一个可写入口，用户就会期待保存、撤销、冲突处理，产品会立刻变成半成品 IDE。\n- 不做 Git 写操作。不 commit、不 push、不切分支。\n- 不做插件系统。v1 的复杂度应该全部花在「读得舒服」上。\n\n## 要做的三件小事\n\n1. **阅读位置记忆**：重新打开文档回到上次读到的段落。\n2. **文档与 Diff 同屏**：审阅 AI 产出时，左右对照而不是来回切换。\n3. **命令面板**：所有能力都能被键盘触达。\n\n## 一个观察\n\n用户打开 Lume 的第一件事，往往不是读代码，而是找 README。第二件事是看 `git status`。\n\n这意味着首页的空状态非常重要：它应该直接展示「最近打开」和「添加工作区」，而不是一张欢迎插画。\n\n## 语气\n\nLume 的文案应该像一位安静的图书管理员：准确、克制、不寒暄。"
  },
  {
    "path": "docs/guide/getting-started.md",
    "content": "# Getting started\n\nLume needs macOS 11+ and Node.js 20+ to build from source.\n\n## Install\n\n```bash\ngit clone https://github.com/lume-reader/lume.git\ncd lume\npnpm install\npnpm tauri dev\n```\n\n## Build a release\n\n```bash\npnpm tauri build\nopen src-tauri/target/release/bundle/macos/Lume.app\n```\n\n## First run\n\n1. Click **Open folder** and pick a repository.\n2. Lume detects Git automatically and loads the README, if there is one.\n3. Use `⌘P` to jump to a file, `⌘⇧F` to search its contents.\n4. `⌘K` opens the command palette. `⌘,` opens settings.\n\n> [!WARNING]\n> Lume never writes to your files. If you need to edit, open the file in your editor of choice.\n\n## Keyboard map\n\n| Shortcut | Action |\n| --- | --- |\n| `⌘P` | Go to file |\n| `⌘⇧F` | Search in files |\n| `⌘K` | Command palette |\n| `⌘B` | Toggle sidebar |\n| `⌘W` | Close tab |\n| `⌘,` | Settings |"
  },
  {
    "path": "src/main.rs",
    "content": "#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]\n\nmod fsx;\nmod git;\nmod protocol;\nmod search;\nmod state;\nmod workspace;\n\nuse serde::Serialize;\n\n#[derive(Serialize, Clone)]\n#[serde(rename_all = \"camelCase\")]\nstruct AppInfo {\n    version: String,\n    platform: String,\n    arch: String,\n}\n\n#[tauri::command]\nfn app_info(app: tauri::AppHandle) -> AppInfo {\n    AppInfo {\n        version: app.package_info().version.to_string(),\n        platform: std::env::consts::OS.to_string(),\n        arch: std::env::consts::ARCH.to_string(),\n    }\n}\n\npub fn run() {\n    tauri::Builder::default()\n        .plugin(tauri_plugin_dialog::init())\n        .plugin(tauri_plugin_opener::init())\n        .register_uri_scheme_protocol(\"lume\", |_app, request| protocol::handle(request))\n        .invoke_handler(tauri::generate_handler![\n            app_info,\n            state::state_load,\n            state::state_save,\n            workspace::workspace_open,\n            fsx::fs_list_dir,\n            fsx::fs_read_file,\n            fsx::fs_file_index,\n            search::search_text,\n            git::git_info,\n            git::git_status,\n            git::git_log,\n            git::git_commit_detail,\n            git::git_worktree_diff,\n            git::git_commit_diff,\n            git::git_file_history,\n        ])\n        .run(tauri::generate_context!())\n        .expect(\"error while running lume\");\n}"
  },
  {
    "path": "src/app/state.ts",
    "content": "import { create } from \"zustand\";\nimport type { PersistedSession, Tab, Workspace } from \"@/types\";\nimport { api } from \"@/lib/ipc\";\n\ninterface AppState {\n  workspaces: Workspace[];\n  activeWorkspaceId: string | null;\n  tabs: Tab[];\n  activeTabId: string | null;\n  settings: AppSettings;\n  hydrated: boolean;\n  openWorkspace: (path: string) => Promise<void>;\n  openFile: (path: string, options?: { line?: number; preview?: boolean }) => void;\n  closeTab: (id: string) => void;\n  setTheme: (theme: ThemePreference) => void;\n}\n\nexport const useAppStore = create<AppState>()((set, get) => ({\n  workspaces: [],\n  activeWorkspaceId: null,\n  tabs: [],\n  activeTabId: null,\n  hydrated: false,\n\n  async openWorkspace(path) {\n    const workspace = await api.workspaceOpen(path);\n    set((state) => ({\n      workspaces: [...state.workspaces.filter((w) => w.id !== workspace.id), workspace],\n      activeWorkspaceId: workspace.id,\n    }));\n  },\n\n  openFile(path, options = {}) {\n    const workspace = get().workspaces.find((w) => w.id === get().activeWorkspaceId);\n    if (!workspace) return;\n    const id = `file:${path}`;\n    const existing = get().tabs.find((tab) => tab.id === id);\n    if (existing) {\n      set({ activeTabId: existing.id });\n      return;\n    }\n    const tab: Tab = {\n      id,\n      workspaceId: workspace.id,\n      target: { kind: \"file\", path, relPath: path.replace(workspace.path + \"/\", \"\") },\n      title: path.slice(path.lastIndexOf(\"/\") + 1),\n      subtitle: \"\",\n      preview: options.preview ?? false,\n      pinned: false,\n      revealToken: 0,\n    };\n    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: tab.id }));\n  },\n\n  closeTab(id) {\n    set((state) => ({\n      tabs: state.tabs.filter((tab) => tab.id !== id),\n      activeTabId: state.activeTabId === id ? null : state.activeTabId,\n    }));\n  },\n\n  setTheme(theme) {\n    set((state) => ({ settings: { ...state.settings, theme } }));\n  },\n}));"
  },
  {
    "path": "src/components/Button.tsx",
    "content": "import { forwardRef, type ButtonHTMLAttributes } from \"react\";\nimport clsx from \"clsx\";\n\ntype Variant = \"primary\" | \"soft\" | \"ghost\" | \"danger\";\n\nexport interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {\n  variant?: Variant;\n  size?: \"sm\" | \"md\";\n}\n\nexport const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(\n  { variant = \"ghost\", size = \"md\", className, ...props },\n  ref,\n) {\n  return (\n    <button\n      ref={ref}\n      className={clsx(\"lm-btn\", `lm-btn--${variant}`, `lm-btn--${size}`, className)}\n      {...props}\n    />\n  );\n});"
  },
  {
    "path": "src/styles/tokens.css",
    "content": ":root[data-theme=\"ink\"] {\n  --bg: #0d0f14;\n  --surface: #15181f;\n  --surface-2: #1b1f27;\n  --text: #e9e4db;\n  --text-2: #9a968d;\n  --text-3: #6d6a63;\n  --border: #23262e;\n  --accent: #e3a267;\n  --accent-soft: #2a2118;\n  --syn-keyword: #d99ac0;\n  --syn-string: #a8c98a;\n  --syn-number: #e5b179;\n  --syn-comment: #6d6a63;\n  --syn-function: #8fc0d8;\n  --syn-type: #c2a8e0;\n}\n\n:root[data-theme=\"paper\"] {\n  --bg: #f7f3ec;\n  --surface: #fffdf8;\n  --text: #2b2723;\n  --accent: #b26a34;\n  --syn-keyword: #a13d6b;\n  --syn-string: #4f7d4b;\n}"
  },
  {
    "path": "examples/demo.ipynb",
    "content": "{\n  \"cells\": [\n    {\n      \"cell_type\": \"markdown\",\n      \"metadata\": {},\n      \"source\": [\n        \"# Token budget experiment\\n\",\n        \"\\n\",\n        \"Measure how much context a review session actually needs. \",\n        \"The hypothesis: **a diff + two docs beat a full repository dump**.\\n\"\n      ]\n    },\n    {\n      \"cell_type\": \"code\",\n      \"execution_count\": 12,\n      \"metadata\": {},\n      \"source\": [\n        \"import json\\n\",\n        \"from pathlib import Path\\n\",\n        \"\\n\",\n        \"fixtures = sorted(Path('fixtures').glob('*.json'))\\n\",\n        \"len(fixtures), fixtures[:3]\"\n      ],\n      \"outputs\": [\n        {\n          \"output_type\": \"execute_result\",\n          \"execution_count\": 12,\n          \"data\": {\n            \"text/plain\": [\n              \"(24,\\n\",\n              \" [PosixPath('fixtures/apply_patch_01.json'),\\n\",\n              \"  PosixPath('fixtures/apply_patch_02.json'),\\n\",\n              \"  PosixPath('fixtures/apply_patch_03.json')])\"\n            ]\n          },\n          \"metadata\": {}\n        }\n      ]\n    },\n    {\n      \"cell_type\": \"markdown\",\n      \"metadata\": {},\n      \"source\": [\n        \"## Result\\n\",\n        \"\\n\",\n        \"| strategy | tokens | answer quality |\\n\",\n        \"| --- | ---: | --- |\\n\",\n        \"| full repo | 182,400 | baseline |\\n\",\n        \"| diff + docs | 11,860 | **+8%** |\\n\"\n      ]\n    },\n    {\n      \"cell_type\": \"code\",\n      \"execution_count\": 13,\n      \"metadata\": {},\n      \"source\": [\n        \"def tokens_per_point(diff_tokens, delta):\\n\",\n        \"    return round(diff_tokens / delta, 1)\\n\",\n        \"\\n\",\n        \"tokens_per_point(11860, 0.08)\"\n      ],\n      \"outputs\": [\n        {\n          \"output_type\": \"execute_result\",\n          \"execution_count\": 13,\n          \"data\": {\n            \"text/plain\": [\n              \"148250.0\"\n            ]\n          },\n          \"metadata\": {}\n        }\n      ]\n    },\n    {\n      \"cell_type\": \"code\",\n      \"execution_count\": 14,\n      \"metadata\": {},\n      \"source\": [\n        \"print('review surface > review volume')\"\n      ],\n      \"outputs\": [\n        {\n          \"output_type\": \"stream\",\n          \"name\": \"stdout\",\n          \"text\": [\n            \"review surface > review volume\\n\"\n          ]\n        }\n      ]\n    }\n  ],\n  \"metadata\": {\n    \"kernelspec\": {\n      \"display_name\": \"Python 3\",\n      \"language\": \"python\",\n      \"name\": \"python3\"\n    },\n    \"language_info\": {\n      \"name\": \"python\",\n      \"version\": \"3.12.4\"\n    }\n  },\n  \"nbformat\": 4,\n  \"nbformat_minor\": 5\n}"
  },
  {
    "path": "patches/fix-session.patch",
    "content": "diff --git a/src/app/session.ts b/src/app/session.ts\nindex 8f3c2a1..1d9b7e4 100644\n--- a/src/app/session.ts\n+++ b/src/app/session.ts\n@@ -14,7 +14,11 @@ export async function restoreSession(state: PersistedState) {\n   const tabs = state.session.tabs.filter((tab) => tab.workspaceId !== null);\n   const active = state.session.activeWorkspaceId;\n \n-  return { tabs, active };\n+  return {\n+    tabs: tabs.slice(0, 24),\n+    active,\n+    reading: state.session.reading ?? {},\n+  };\n }\n \n export function persistSession(store: AppStore) {\n@@ -31,7 +35,9 @@ export function persistSession(store: AppStore) {\n     tabs: store.tabs.map((tab) => ({\n       workspaceId: tab.workspaceId,\n       target: tab.target,\n+      pinned: tab.pinned,\n     })),\n+    activeTabByWorkspace: store.activeTabByWorkspace,\n   };\n }"
  },
  {
    "path": "package.json",
    "content": "{\n  \"name\": \"lume\",\n  \"private\": true,\n  \"version\": \"0.1.0\",\n  \"scripts\": {\n    \"dev\": \"vite\",\n    \"build\": \"tsc --noEmit && vite build\",\n    \"tauri\": \"tauri\"\n  },\n  \"dependencies\": {\n    \"react\": \"^19.3.1\",\n    \"zustand\": \"^5.1.0\",\n    \"mermaid\": \"^12.3.0\"\n  }\n}"
  },
  {
    "path": ".gitignore",
    "content": "node_modules\ndist\n.DS_Store\nsrc-tauri/target\n*.log\n"
  },
  {
    "path": "scripts/release.sh",
    "content": "#!/usr/bin/env bash\nset -euo pipefail\n\npnpm build\npnpm tauri build\necho \"Built: src-tauri/target/release/bundle/macos/Lume.app\"\n"
  },
  {
    "path": "assets/lume-cover.png",
    "kind": "image"
  },
  // Two text files with several separated edits, used by the file-comparison
  // scene and e2e: enough change chunks to exercise prev/next navigation.
  {
    "path": "examples/compare-left.txt",
    "content": "# Release notes — compare fixture\n\nLume keeps the reading surface deliberately small.\n\n## Reading\n\n- Markdown and Mermaid render inline.\n- The outline follows the document.\n- Reading positions are remembered.\n\n## Review\n\n- Diffs are read-only.\n- Changes are grouped by file.\n\n## Performance\n\n- The tree loads lazily.\n- Search runs in Rust.\n\n## Limits\n\n- No terminal yet.\n- No remote branch list yet.\n"
  },
  {
    "path": "examples/compare-right.txt",
    "content": "# Release notes — compare fixture\n\nLume keeps the reading surface deliberately small.\n\n## Reading\n\n- Markdown, Mermaid and KaTeX render inline.\n- The outline follows the document.\n- Reading positions are remembered.\n- Tables scroll instead of clipping.\n\n## Review\n\n- Diffs and file comparisons are read-only.\n- Changes are grouped by file.\n\n## Performance\n\n- The tree loads lazily.\n- Search runs in Rust.\n\n## Limits\n\n- Terminals keep running while hidden.\n- No remote branch list yet.\n"
  },
  {
    "path": "assets/architecture.svg",
    "kind": "image"
  },
  {
    "path": "playground/preview.html",
    "content": "<!doctype html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\" />\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n<title>Lume · HTML preview</title>\n<style>\n  :root { color-scheme: dark; }\n  * { box-sizing: border-box; }\n  body {\n    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 48px;\n    font-family: ui-sans-serif, -apple-system, \"Segoe UI\", \"PingFang SC\", sans-serif;\n    background:\n      radial-gradient(900px 520px at 70% 20%, rgba(227,162,103,.18), transparent 65%),\n      linear-gradient(180deg, #141722 0%, #0b0d12 100%);\n    color: #ece7dd;\n  }\n  main { width: min(880px, 100%); }\n  .eyebrow {\n    margin: 0 0 18px; font-size: 11px; letter-spacing: .18em; color: #e3a267;\n  }\n  h1 {\n    margin: 0; font-family: \"Iowan Old Style\", \"Songti SC\", Georgia, serif;\n    font-size: clamp(40px, 6vw, 64px); font-weight: 500; line-height: 1.05; letter-spacing: -.02em;\n  }\n  h1 em { color: #e3a267; font-style: normal; }\n  .lede { margin: 22px 0 34px; max-width: 560px; font-size: 15px; line-height: 1.75; color: #a29c92; }\n  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }\n  .card {\n    padding: 18px; border: 1px solid #2b303a; border-radius: 14px;\n    background: rgba(21,24,31,.72); backdrop-filter: blur(6px);\n  }\n  .card strong { display: block; font-size: 13px; margin-bottom: 6px; color: #ece7dd; }\n  .card span { font-size: 11.5px; line-height: 1.55; color: #8b857b; }\n  footer {\n    display: flex; justify-content: space-between; gap: 16px; margin-top: 34px;\n    padding-top: 18px; border-top: 1px solid #23262e;\n    font-size: 10.5px; color: #6f6a62; letter-spacing: .04em;\n  }\n  code { font-family: \"SF Mono\", ui-monospace, monospace; color: #8fc0d8; }\n</style>\n</head>\n<body>\n  <main>\n    <p class=\"eyebrow\">LOCAL HTML ARTIFACT</p>\n    <h1>HTML artifacts,<br /><em>without leaving the room.</em></h1>\n    <p class=\"lede\">这是 AI 产出的本地 HTML 页面，在 Lume 的沙箱 iframe 中渲染。相对资源与内联脚本正常工作，但页面读不到工作区之外的文件。</p>\n    <div class=\"cards\">\n      <div class=\"card\"><strong>Sandboxed</strong><span>iframe sandbox，无 allow-same-origin，无法接触宿主应用。</span></div>\n      <div class=\"card\"><strong>Offline</strong><span><code>connect-src 'none'</code>，预览页不能把数据发到远端。</span></div>\n      <div class=\"card\"><strong>Scoped</strong><span>lume:// 只服务已打开工作区内的资源。</span></div>\n    </div>\n    <footer>\n      <span>generated by an AI agent · previewed read-only</span>\n      <span id=\"clock\"></span>\n    </footer>\n  </main>\n  <script>\n    document.getElementById(\"clock\").textContent = new Date().toLocaleString(\"zh-CN\");\n  </script>\n</body>\n</html>\n"
  },
  { "path": "documents/lume-overview.pdf", "kind": "binary" },
  { "path": "documents/spec.docx", "kind": "binary" },
  { "path": "documents/deck.pptx", "kind": "binary" },
  { "path": "documents/budget.xlsx", "kind": "binary" },
  { "path": "archives/bundle.zip", "kind": "binary" },
  { "path": "media/agent-demo.mp4", "kind": "binary" },
  { "path": "media/ambient.mp3", "kind": "binary" }
];

/** Compact JSON fixture: nested objects/arrays, unicode and a trailing newline. */
const MOCK_APP_JSON =
  JSON.stringify({
    name: "Lume",
    version: "0.1.0",
    nested: {
      unicode: "你好，世界 🌙",
      accented: "café naïve · résumé",
      numbers: [1, 2.5, -3, 1e6, 0.0001],
      flags: { dark: true, beta: false, legacy: null },
      empty: {},
    },
    people: [
      { id: 1, name: "Ada", roles: ["admin", "reader"] },
      { id: 2, name: "Lin", roles: ["reader"], note: "日本語のテキスト" },
    ],
    tags: ["json", "tools", "阅读"],
    meta: { generated: 1764000000000, path: "/Users/demo/atlas/config/app.json" },
  }) + "\n";

/** Deliberately invalid JSON (trailing comma in an array) for the error jump test. */
const MOCK_BROKEN_JSON = `{
  "name": "broken",
  "items": [
    1,
    2,
  ],
  "ok": true
}
`;

/** JSONC: comments and trailing commas are accepted, and the UI labels it JSONC. */
const MOCK_WORKSPACE_JSONC = `// Workspace defaults for the atlas demo.
{
  "name": "atlas",
  "roots": [
    "../atlas", // primary folder
    "../field-notes",
  ],
  "settings": {
    /* JSONC keeps comments and trailing commas. */
    "theme": "ink",
    "showHidden": false,
  },
}
`;

/** A YAML file that must NOT get the JSON toolbar. */
const MOCK_SETTINGS_YAML = `# YAML is not JSON: the JSON tools stay hidden.
theme: ink
language: zh
roots:
  - ../atlas
  - ../field-notes
editor:
  wordWrap: true
`;

/** Long JSON file (600 nested records) used for tree search and the node cap. */
function mockInventoryJson(): string {
  const items = Array.from({ length: 600 }, (_, index) => {
    const id = index + 1;
    return {
      id,
      sku: "LM-" + String(id).padStart(4, "0"),
      name: index % 7 === 0 ? "阅读器 " + id + " 号" : "Reading lamp " + id,
      zone: ["north", "south", "east", "west"][index % 4],
      stock: (index * 37) % 240,
      tags: index % 5 === 0 ? ["review", "quiet"] : ["shelf"],
      dimensions: { width: 12 + (index % 9), height: 30 + (index % 11), unit: "cm" },
    };
  });
  return JSON.stringify({ generatedAt: "2026-11-24T09:30:00Z", count: items.length, items }, null, 2) + "\n";
}

/** Fixtures for the JSON tooling e2e suite (task-39). */
MOCK_ATLAS_FILES.push(
  { path: "config/app.json", content: MOCK_APP_JSON },
  { path: "config/workspace.jsonc", content: MOCK_WORKSPACE_JSONC },
  { path: "config/broken.json", content: MOCK_BROKEN_JSON },
  { path: "config/settings.yaml", content: MOCK_SETTINGS_YAML },
  { path: "config/inventory.json", content: mockInventoryJson() },
  {
    path: "data/eval-metrics.csv",
    content: "model,accuracy,latency_ms,note\nclaude-4,96.4,820,baseline\ngemini-4,97.8,610,fastest\ngpt-5,95.9,940,steady\n",
  },
  {
    path: "data/runs.jsonl",
    content: '{"run":1,"status":"pass","tokens":412}\n{"run":2,"status":"fail","tokens":890,"reason":"timeout"}\n',
  },
);


export const MOCK_RESEARCH_FILES: MockFile[] = [
  {
    path: "README.md",
    content:
      "# Research log\n\nNotes that did not fit in the product repository. Every entry links back to a decision.\n\n- [Plan](./docs/plan.md)\n- [Experiment](./src/experiment.ts)\n",
  },
  {
    path: "docs/plan.md",
    content:
      "# Reading-surface study · plan\n\n1. Recruit six reviewers.\n2. Measure time-to-understand for a diff plus two docs.\n3. Compare with a full repository dump.\n\n> Hypothesis: context beats volume.\n",
  },
  {
    path: "docs/findings.md",
    content:
      "# Findings\n\n- Reviewers read the diff first, then the linked document.\n- The outline was used more often than search.\n- Quick open replaced the tree for known file names.\n",
  },
  {
    path: "src/experiment.ts",
    content:
      "export interface Trial {\n  id: string;\n  tokens: number;\n  accuracy: number;\n}\n\nexport function summarize(trials: Trial[]) {\n  const tokens = trials.reduce((total, trial) => total + trial.tokens, 0);\n  const accuracy = trials.reduce((total, trial) => total + trial.accuracy, 0) / trials.length;\n  return { tokens, accuracy };\n}\n",
  },
];

export const MOCK_NOTES_FILES: MockFile[] = [
  {
    path: "2026-11-20-reading-surface.md",
    content: "# 2026-11-20 · Reading surface\n\nReading surface over reading volume.\n\n- Diff first\n- Docs second\n- Everything else is noise\n",
  },
  {
    path: "2026-11-18-ai-review.md",
    content: "# 2026-11-18 · AI review\n\n> The bottleneck moved from writing to reading.\n\nA review surface needs three things: **context**, **diff**, and **quiet**.\n",
  },
  {
    path: "README.md",
    content: "# Field notes\n\nA tiny workspace for ideas that do not deserve a repository yet.\n",
  },
];

export const MOCK_README_ORIGINAL = "# Lume\n\n> 为代码与文档留一间安静的阅览室。Lume 只做一件事：**让你专注地读 AI 和团队刚产出的东西**。\n\n![Lume](../assets/lume-cover.png)\n\n## 为什么是「只读」\n\nAI 写代码的速度已经超过了人读代码的速度，也超过了人审查代码的速度。我们缺的不是又一个编辑器，而是一个**看得清结果**的地方：\n\n- **代码变更**：一眼看清 AI 改了什么，而不是在 1000 行 diff 里游泳\n- **文档产出**：Markdown、Mermaid、公式、图片，所见即所得\n- **零噪音**：默认只读，不会手滑改掉一行代码\n\n> [!NOTE]\n> 只读不是能力缺失，是产品态度。Lume 是**审阅面**，不是生产工具。\n\n> [!TIP]\n> 把项目文件夹拖进窗口即可添加工作区，Git 仓库会自动识别。\n\n## 一次阅读动线\n\n```mermaid\nflowchart LR\n  A[打开工作区] --> B[文件树 / 快速打开]\n  B --> C{文件类型}\n  C -->|Markdown| D[文档渲染 + 大纲]\n  C -->|代码| E[只读代码视图]\n  C -->|变更| F[Diff 审阅]\n  D --> G[读完，关掉]\n  E --> G\n  F --> G\n```\n\n## 核心能力\n\n| 能力 | 说明 | 状态 |\n| --- | --- | --- |\n| 工作区 | 多文件夹独立管理，自动识别 Git | 已实现 |\n| Markdown | GFM、Mermaid、KaTeX、GitHub Alerts | 已实现 |\n| 代码查看 | CodeMirror 6、只读、行号锚点 | 已实现 |\n| Git 审阅 | 状态、Diff、提交历史、文件历史 | 已实现 |\n| 全文搜索 | Rust 侧遍历，支持正则与过滤 | 已实现 |\n| 主题 | 4 套主题，跟随系统 | 已实现 |\n\n## 一点数学\n\n行内公式 $E = mc^2$，以及独立公式：\n\n$$\n\\text{阅读效率} = \\frac{\\text{被理解的信息}}{\\text{消耗的注意力}}\n$$\n\n## 待办\n\n- [x] 工作区与标签页\n- [x] Markdown / Mermaid / 公式\n- [ ] 更多语言的语法高亮\n- [x] Windows 版本\n- [ ] 文档与代码的同屏对照\n\n## 目录结构\n\n```text\nlume/\n├── src/              # React 前端\n├── src-tauri/        # Rust 核心\n└── docs/             # 你现在读到的文档\n```\n\n继续阅读：[架构说明](./docs/architecture.md) · [快速开始](./docs/guide/getting-started.md)\n\n---\n\nFootnote 示例[^1]。\n\n[^1]: Lume 的图标是一弯月亮，因为它只负责照亮，不负责书写。";

export const MOCK_ARCH_ORIGINAL = "# Architecture\n\nLume is intentionally small. A Rust core owns the filesystem, Git and search; a React shell owns reading.\n\n## The shape of things\n\n```mermaid\nflowchart TB\n  subgraph WebView\n    UI[React 19 + Zustand]\n    CM[CodeMirror 6]\n    MD[markdown-it + Mermaid + KaTeX]\n  end\n  subgraph Rust\n    IPC[Tauri commands]\n    FS[fsx / encoding]\n    GIT[libgit2]\n    SEARCH[ignore + regex]\n  end\n  UI -->|invoke| IPC\n  IPC --> FS\n  IPC --> GIT";

export function toFileContent(file: MockFile, root: string): FileContent {
  const absolute = root + "/" + file.path;
  const kind = file.kind === "image" ? "image" : file.kind === "binary" ? "binary" : "text";
  const content = file.content ?? null;
  return {
    path: absolute,
    name: file.path.slice(file.path.lastIndexOf("/") + 1),
    relPath: file.path,
    kind,
    content,
    encoding: "UTF-8",
    size: content ? new TextEncoder().encode(content).length : 245_760,
    truncated: false,
    eol: "lf",
    lines: content ? content.split("\n").length : 0,
    mtime: Date.now() - 1000 * 60 * 42,
  };
}

export function findMockFile(root: string, relative: string): MockFile | undefined {
  const list =
    root === "/Users/demo/field-notes"
      ? MOCK_NOTES_FILES
      : root === "/Users/demo/research"
        ? MOCK_RESEARCH_FILES
        : MOCK_ATLAS_FILES;
  return list.find((file) => file.path === relative.replace(/^\/+/, ""));
}
