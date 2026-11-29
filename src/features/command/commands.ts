import type { LucideIcon } from "lucide-react";
import {
  ArrowLeft,
  ArrowRight,
  Columns2,
  Eraser,
  FileSearch,
  Search,
  Files,
  FolderGit2,
  GitBranch,
  House,
  PanelLeft,
  PanelRight,
  PanelRightClose,
  X,
  FilePlus,
  FolderTree,
  Save,
  Languages,
  Keyboard,
  Command,
  SquareStack,
  SquareTerminal,
  UserRoundPen,
  GitCommitHorizontal,
  History,
  LocateFixed,
  CircleArrowUp,
  LogOut,
  Redo2,
  Scan,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { runBlameCommand } from "@/features/viewer/code/blame/controller";
import type { TKey } from "@/i18n";
import { translate } from "@/i18n";
import { api } from "@/lib/ipc";
import type { CliOutcome } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { THEME_IDS, resolveTheme } from "@/lib/theme";
import { isMac } from "@/lib/platform";
import { goBack, goForward } from "@/features/navigation/navigation";
import type { ThemeId } from "@/types";
import { ACTION_ICON } from "@/ui/actionIcons";
import { TerminalGlyph } from "@/features/terminal/TerminalGlyph";
import { revealActiveInExplorer } from "@/features/explorer/revealInExplorer";
import { useUpdateStore } from "@/features/update/updateStore";

export type CommandGroup = "navigation" | "view" | "workspace" | "appearance" | "help";

export interface CommandDef {
  id: string;
  group: CommandGroup;
  titleKey: TKey;
  icon: LucideIcon;
  shortcut?: string;
  keywords?: string;
  run: () => void;
}

const store = () => useAppStore.getState();

const setTheme = (theme: ThemeId | "system") => store().updateSettings({ theme });

function cliOutcomeMessage(outcome: CliOutcome, t: (key: TKey, params?: Record<string, string>) => string): string {
  switch (outcome.kind) {
    case "installed":
      return t("cli.installed", { link: outcome.link });
    case "uninstalled":
      return t("cli.uninstalled", { link: outcome.link });
    case "notInstalled":
      return t("cli.notInstalled", { link: outcome.link });
    case "foreign":
      return outcome.target
        ? t("cli.foreign", { link: outcome.link, target: outcome.target })
        : t("cli.foreignFile", { link: outcome.link });
    case "blocked":
      return t("cli.blocked", { link: outcome.link });
    case "notBundled":
      return t("cli.notBundled");
    case "cancelled":
      return t("cli.cancelled");
  }
}

/**
 * Install or uninstall the `lume` shell command (menu Lume ▸ Install 'lume'
 * Command… and the command palette) and report the outcome in the app toast.
 */
export async function runCliCommand(action: "install" | "uninstall"): Promise<void> {
  const t = (key: TKey, params?: Record<string, string>) => translate(store().settings.language, key, params);
  try {
    const outcome = action === "install" ? await api.cliInstall() : await api.cliUninstall();
    store().setWorkspaceError(cliOutcomeMessage(outcome, t));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store().setWorkspaceError(t("cli.failed", { message }));
  }
}

/** Send a native-menu command id through the renderer's shared handler. */
function menuCommand(id: string): void {
  window.dispatchEvent(new CustomEvent("lume:menu", { detail: id }));
}

/**
 * Commands that exist only in the macOS menu bar. Windows draws its own title
 * bar (no native menu bar), so the palette carries these entries; macOS keeps
 * its palette unchanged.
 */
const MENU_FALLBACK_COMMANDS: CommandDef[] = [
  {
    id: "undo",
    group: "view",
    titleKey: "cmd.undo",
    icon: Undo2,
    shortcut: "mod+z",
    keywords: "undo history revert",
    run: () => menuCommand("undo"),
  },
  {
    id: "redo",
    group: "view",
    titleKey: "cmd.redo",
    icon: Redo2,
    shortcut: "mod+shift+z",
    keywords: "redo history",
    run: () => menuCommand("redo"),
  },
  {
    id: "find",
    group: "view",
    titleKey: "cmd.find",
    icon: Search,
    shortcut: "mod+f",
    keywords: "find search in file",
    run: () => menuCommand("find"),
  },
  {
    id: "reopen-closed-tab",
    group: "view",
    titleKey: "cmd.reopenClosedTab",
    icon: History,
    shortcut: "mod+shift+t",
    keywords: "reopen closed tab restore",
    run: () => menuCommand("reopen-closed-tab"),
  },
  {
    id: "zoom-in",
    group: "view",
    titleKey: "cmd.zoomIn",
    icon: ZoomIn,
    shortcut: "mod+=",
    keywords: "zoom interface bigger",
    run: () => menuCommand("zoom-in"),
  },
  {
    id: "zoom-out",
    group: "view",
    titleKey: "cmd.zoomOut",
    icon: ZoomOut,
    shortcut: "mod+-",
    keywords: "zoom interface smaller",
    run: () => menuCommand("zoom-out"),
  },
  {
    id: "zoom-reset",
    group: "view",
    titleKey: "cmd.zoomReset",
    icon: Scan,
    shortcut: "mod+0",
    keywords: "zoom actual size reset",
    run: () => menuCommand("zoom-reset"),
  },
  {
    id: "quit",
    group: "help",
    titleKey: "cmd.quit",
    icon: LogOut,
    shortcut: "mod+q",
    keywords: "quit exit close window",
    run: () => menuCommand("quit"),
  },
];

/**
 * Command palette "Check for updates": an offered update opens the status bar
 * popover; "up to date" and failures answer in the app toast.
 */
export async function runUpdateCheck(): Promise<void> {
  const t = (key: TKey, params?: Record<string, string>) => translate(store().settings.language, key, params);
  const result = await useUpdateStore.getState().check("manual");
  if (result?.kind === "found") useUpdateStore.getState().setPopoverOpen(true);
  else if (result?.kind === "upToDate") store().setWorkspaceError(t("update.upToDate", { version: result.version }));
  else if (result?.kind === "failed") store().setWorkspaceError(t("update.checkFailed"));
}

export const COMMANDS: CommandDef[] = [
  {
    id: "go-to-file",
    group: "navigation",
    titleKey: "cmd.quickOpen",
    icon: FileSearch,
    shortcut: "mod+p",
    keywords: "quick open jump file",
    run: () => store().setQuickOpenOpen(true),
  },
  {
    id: "search-in-files",
    group: "navigation",
    titleKey: "cmd.search",
    icon: Search,
    shortcut: "mod+shift+f",
    keywords: "grep find text",
    run: () => store().setSidebarView("search"),
  },
  {
    id: "go-back",
    group: "navigation",
    titleKey: "cmd.goBack",
    icon: ArrowLeft,
    // VS Code defaults: Ctrl+- on macOS, Alt+Left elsewhere.
    shortcut: isMac ? "ctrl+-" : "alt+left",
    keywords: "navigate back previous location history definition jump",
    run: goBack,
  },
  {
    id: "go-forward",
    group: "navigation",
    titleKey: "cmd.goForward",
    icon: ArrowRight,
    shortcut: isMac ? "ctrl+shift+-" : "alt+right",
    keywords: "navigate forward next location history definition jump",
    run: goForward,
  },
  {
    id: "show-files",
    group: "navigation",
    titleKey: "cmd.files",
    icon: Files,
    shortcut: "mod+shift+e",
    run: () => store().setSidebarView("files"),
  },
  {
    id: "reveal-in-tree",
    group: "navigation",
    titleKey: "cmd.revealInTree",
    icon: LocateFixed,
    keywords: "reveal locate active file explorer tree sidebar select 定位 文件树",
    run: () => void revealActiveInExplorer(),
  },
  {
    id: "show-changes",
    group: "navigation",
    titleKey: "cmd.git",
    icon: GitBranch,
    run: () => store().setSidebarView("git"),
  },
  {
    id: "welcome",
    group: "navigation",
    titleKey: "cmd.welcome",
    icon: House,
    keywords: "home start recent",
    run: () => store().setWelcomeOpen(true),
  },
  {
    id: "toggle-sidebar",
    group: "view",
    titleKey: "cmd.toggleSidebar",
    icon: PanelLeft,
    shortcut: "mod+b",
    run: () => store().toggleSidebar(),
  },
  {
    id: "toggle-outline",
    group: "view",
    titleKey: "cmd.toggleOutline",
    icon: PanelRight,
    run: () => store().toggleOutline(),
  },
  {
    id: "toggle-terminal",
    group: "view",
    titleKey: "terminal.toggle",
    icon: TerminalGlyph,
    shortcut: "mod+j",
    keywords: "shell console pty",
    run: () => store().toggleTerminal(),
  },
  {
    id: "toggle-git-blame",
    group: "view",
    titleKey: "blame.toggle",
    icon: UserRoundPen,
    shortcut: "mod+alt+a",
    keywords: "git blame annotate author history line 标注 作者 注解",
    run: () => store().toggleBlame(),
  },
  {
    id: "review-clear",
    group: "view",
    titleKey: "cmd.clearReviewMarks",
    icon: Eraser,
    keywords: "git review viewed clear reset marks 已看 清除 审阅",
    run: () => {
      const state = store();
      for (const root of Object.keys(state.reviewMarks)) state.clearReviewed(root);
    },
  },
  {
    id: "git-blame-open-commit",
    group: "view",
    titleKey: "blame.openLineCommit",
    icon: GitCommitHorizontal,
    keywords: "git blame annotate commit line 提交",
    run: () => runBlameCommand("open-commit"),
  },
  {
    id: "git-blame-show-before",
    group: "view",
    titleKey: "blame.lineBefore",
    icon: History,
    keywords: "git blame annotate previous version parent history 历史 版本",
    run: () => runBlameCommand("show-before"),
  },
  {
    id: "close-tab",
    group: "view",
    titleKey: "cmd.closeTab",
    icon: X,
    shortcut: "mod+w",
    run: () => {
      const state = store();
      if (state.activeTabId) state.closeTab(state.activeTabId);
    },
  },
  {
    id: "close-all-tabs",
    group: "view",
    titleKey: "cmd.closeAllTabs",
    icon: SquareStack,
    run: () => store().closeAllTabs(),
  },
  {
    id: "open-active-to-side",
    group: "view",
    titleKey: "cmd.openActiveToSide",
    icon: Columns2,
    keywords: "split side pane two files beside",
    run: () => store().openActiveInSplit(),
  },
  {
    id: "close-split",
    group: "view",
    titleKey: "cmd.closeSplit",
    icon: PanelRightClose,
    keywords: "split pane unsplit close",
    run: () => store().closeSplit(),
  },
  {
    id: "open-file",
    group: "workspace",
    titleKey: "cmd.openFile",
    icon: FilePlus,
    shortcut: "mod+shift+o",
    keywords: "open file standalone single markdown read",
    run: () => void store().openFileInteractive(),
  },
  {
    id: "open-workspace-file",
    group: "workspace",
    titleKey: "cmd.openWorkspaceFile",
    icon: FolderTree,
    shortcut: "mod+alt+o",
    keywords: "code-workspace workspace file multi root folders",
    run: () => void store().openWorkspaceFileInteractive(),
  },
  {
    id: "open-folder-as-workspace",
    group: "workspace",
    titleKey: "cmd.openFolderAsWorkspace",
    icon: FolderGit2,
    shortcut: "mod+alt+shift+o",
    keywords: "folder workspace create descriptor code-workspace",
    run: () => void store().openFolderAsWorkspaceInteractive(),
  },
  {
    id: "open-folder",
    group: "workspace",
    titleKey: "cmd.openFolder",
    icon: ACTION_ICON.chooseFolder,
    shortcut: "mod+o",
    run: () => void store().addWorkspaceInteractive(),
  },
  {
    id: "save-file",
    group: "workspace",
    titleKey: "cmd.save",
    icon: Save,
    shortcut: "mod+s",
    keywords: "write save disk editable text",
    run: () => store().requestSaveFocused(),
  },
  {
    id: "save-all",
    group: "workspace",
    titleKey: "cmd.saveAll",
    icon: Save,
    shortcut: "mod+alt+s",
    keywords: "write save all disk editable text",
    run: () => store().requestSaveAll(),
  },
  {
    id: "refresh",
    group: "workspace",
    titleKey: "cmd.refresh",
    icon: ACTION_ICON.refresh,
    shortcut: "mod+r",
    run: () => store().refreshWorkspace(),
  },
  {
    id: "settings",
    group: "appearance",
    titleKey: "cmd.openSettings",
    icon: ACTION_ICON.settings,
    shortcut: "mod+,",
    run: () => store().setSettingsOpen(true),
  },
  {
    id: "cycle-theme",
    group: "appearance",
    titleKey: "cmd.themeNext",
    icon: ACTION_ICON.cycleTheme,
    keywords: "appearance color dark light",
    run: () => {
      const current = resolveTheme(store().settings.theme, store().settings);
      const index = THEME_IDS.indexOf(current);
      setTheme(THEME_IDS[(index + 1) % THEME_IDS.length]);
    },
  },
  {
    id: "theme-paper",
    group: "appearance",
    titleKey: "settings.theme.paper",
    icon: Command,
    keywords: "light warm theme",
    run: () => setTheme("paper"),
  },
  {
    id: "theme-linen",
    group: "appearance",
    titleKey: "settings.theme.linen",
    icon: Command,
    keywords: "light cool theme",
    run: () => setTheme("linen"),
  },
  {
    id: "theme-ink",
    group: "appearance",
    titleKey: "settings.theme.ink",
    icon: Command,
    keywords: "dark warm theme",
    run: () => setTheme("ink"),
  },
  {
    id: "theme-slate",
    group: "appearance",
    titleKey: "settings.theme.slate",
    icon: Command,
    keywords: "dark cool theme",
    run: () => setTheme("slate"),
  },
  {
    id: "toggle-language",
    group: "appearance",
    titleKey: "cmd.langToggle",
    icon: Languages,
    keywords: "chinese english i18n",
    run: () => store().updateSettings({ language: store().settings.language === "zh" ? "en" : "zh" }),
  },
  {
    id: "cli-install",
    group: "help",
    titleKey: "cmd.cliInstall",
    icon: SquareTerminal,
    keywords: "shell command terminal path code cli install",
    run: () => void runCliCommand("install"),
  },
  {
    id: "cli-uninstall",
    group: "help",
    titleKey: "cmd.cliUninstall",
    icon: SquareTerminal,
    keywords: "shell command terminal path code cli uninstall remove",
    run: () => void runCliCommand("uninstall"),
  },
  {
    id: "check-updates",
    group: "help",
    titleKey: "cmd.checkUpdates",
    icon: CircleArrowUp,
    keywords: "update upgrade new version release download 更新 升级 新版本",
    run: () => void runUpdateCheck(),
  },
  {
    id: "shortcuts",
    group: "help",
    titleKey: "cmd.shortcuts",
    icon: Keyboard,
    shortcut: "mod+/",
    run: () => store().setShortcutsOpen(true),
  },
  ...(isMac ? [] : MENU_FALLBACK_COMMANDS),
];

export const COMMAND_GROUPS: { group: CommandGroup; labelKey: TKey }[] = [
  { group: "navigation", labelKey: "palette.group.navigation" },
  { group: "view", labelKey: "palette.group.view" },
  { group: "workspace", labelKey: "palette.group.workspace" },
  { group: "appearance", labelKey: "palette.group.appearance" },
  { group: "help", labelKey: "palette.group.help" },
];
