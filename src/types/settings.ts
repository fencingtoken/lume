// App settings and theme identifiers (persisted with the session).
// Re-exported by src/types.ts; import from "@/types".

export type ThemeId = "paper" | "linen" | "ink" | "slate";
export type ThemePreference = "system" | ThemeId;
/** Themes "Follow system" can use for a light / dark appearance. */
export type LightThemeId = "paper" | "linen";
export type DarkThemeId = "ink" | "slate";
export type Language = "zh" | "en";
export type CodeFontId = "jetbrains" | "system-mono" | "menlo";
export type DocWidth = "narrow" | "wide" | "full";

export interface AppSettings {
  theme: ThemePreference;
  /** Theme "Follow system" uses while macOS is in light appearance. */
  systemLightTheme: LightThemeId;
  /** Theme "Follow system" uses while macOS is in dark appearance. */
  systemDarkTheme: DarkThemeId;
  language: Language;
  codeFontSize: number;
  codeFontFamily: CodeFontId;
  docFontSize: number;
  wordWrap: boolean;
  lineNumbers: boolean;
  /** Diff views hide changes that only touch whitespace (like git diff -w). */
  diffIgnoreWhitespace: boolean;
  docWidth: DocWidth;
  docTableWrap: boolean;
  showOutline: boolean;
  sidebarWidth: number;
  outlineWidth: number;
  ignorePatterns: string[];
  showIgnored: boolean;
  /** The file tree follows the active file: expand, select, scroll (VS Code explorer.autoReveal). */
  explorerAutoReveal: boolean;
  reduceMotion: boolean;
  terminalHeight: number;
  /** 0.45–1.0; controls the alpha of title bar / sidebar / panel materials. */
  materialOpacity: number;
  /** Tab bar overflow behaviour: one scrolling row, or multiple wrapped rows. */
  tabBarMode: "scroll" | "wrap";
  /** Reload open files and refresh the tree when they change on disk. */
  autoRefresh: boolean;
  /** Text files open in an editor; images/PDF/Office/media stay read-only previews. */
  editableText: boolean;
  /** Initial Markdown view mode for a newly opened tab. */
  markdownDefaultMode: "preview" | "split" | "edit";
  /** How the Markdown editor shows markup: live preview (Obsidian-style) or plain text. */
  markdownEditStyle: "live" | "plain";
  /** Interface zoom in percent; one of UI_ZOOM_LEVELS (80–150). */
  uiZoom: number;
  /** Interface text size: base 12 / 13 / 14 px (src/lib/uiTextSize.ts). */
  uiTextSize: "small" | "standard" | "large";
  /** Terminal font size in px (11–20). */
  terminalFontSize: number;
  /** Read latest.json from GitHub at launch and every 6 h (manual checks always work). */
  autoCheckUpdates: boolean;
  /** Version the user chose "Skip this version" for; "" when none. Kept by Reset. */
  skippedUpdateVersion: string;
  /** Epoch ms of the last successful update check; 0 = never. Kept by Reset. */
  lastUpdateCheckAt: number;
}
