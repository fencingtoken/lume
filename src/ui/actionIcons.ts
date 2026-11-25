import {
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FileText,
  FolderInput,
  FolderOpen,
  FolderOutput,
  FolderPlus,
  FolderRoot,
  Link2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  Settings2,
  SunMoon,
  type LucideIcon,
} from "lucide-react";

/**
 * One icon per action, app-wide. Menus, toolbars and buttons that perform the
 * same action import its icon from here so the meaning of a glyph never
 * drifts between surfaces. Add an entry before reusing a glyph for a new
 * meaning; every value here must stay unique.
 */
export const ACTION_ICON = {
  copy: Copy,
  cut: Scissors,
  paste: ClipboardPaste,
  /** Copy a file's absolute path. */
  copyPath: ClipboardCopy,
  /** Copy a path relative to its workspace root. */
  copyRelativePath: FolderRoot,
  /** Copy a link to a line or heading. */
  copyLink: Link2,
  /** Show the item in Finder. */
  reveal: FolderOpen,
  /** Pick an existing folder (dialog or drop) and bring it into Lume. */
  chooseFolder: FolderInput,
  newFolder: FolderPlus,
  /** Move an entry to another folder. */
  move: FolderOutput,
  /** Open the file inside Lume. */
  openFile: FileText,
  /** Open in the default macOS app (or browser for URLs). */
  openExternal: ExternalLink,
  /** Reload from disk / retry a failed load. */
  refresh: RefreshCw,
  /** Restart a process (terminal session). */
  restart: RotateCw,
  /** Reset a setting to its default. */
  reset: RotateCcw,
  /** Cycle the theme. SunMoon, not Moon: the crescent is Lume's brand mark. */
  cycleTheme: SunMoon,
  settings: Settings2,
} as const satisfies Record<string, LucideIcon>;
