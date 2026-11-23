import type { AppSettings } from "@/types";

export const APP_VERSION = "0.1.0";

export const DEFAULT_IGNORE_PATTERNS = [
  ".git",
  ".hg",
  ".svn",
  ".DS_Store",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".idea",
  ".vscode",
];

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "system",
  language: "zh",
  codeFontSize: 13,
  codeFontFamily: "jetbrains",
  docFontSize: 16,
  wordWrap: false,
  lineNumbers: true,
  docWidth: "narrow",
  showOutline: true,
  sidebarWidth: 300,
  outlineWidth: 248,
  ignorePatterns: DEFAULT_IGNORE_PATTERNS,
  showIgnored: false,
  reduceMotion: false,
  terminalHeight: 260,
  materialOpacity: 0.82,
  tabBarMode: "scroll",
  autoRefresh: true,
  editableText: true,
};

export const DEFAULT_SESSION = {
  activeWorkspaceId: null,
  tabs: [],
  activeTabByWorkspace: {},
  expanded: {},
  reading: {},
  sidebarView: "files" as const,
  sidebarOpen: true,
  outlineOpen: true,
  terminalOpen: false,
};
