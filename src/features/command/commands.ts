import type { LucideIcon } from "lucide-react";
import {
  ArrowLeft,
  ArrowRight,
  Columns2,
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
} from "lucide-react";
import type { TKey } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { THEME_IDS, resolveTheme } from "@/lib/theme";
import { isMac } from "@/lib/platform";
import { goBack, goForward } from "@/features/navigation/navigation";
import type { ThemeId } from "@/types";
import { ACTION_ICON } from "@/ui/actionIcons";
import { TerminalGlyph } from "@/features/terminal/TerminalGlyph";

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
      const current = resolveTheme(store().settings.theme);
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
    id: "shortcuts",
    group: "help",
    titleKey: "cmd.shortcuts",
    icon: Keyboard,
    shortcut: "mod+/",
    run: () => store().setShortcutsOpen(true),
  },
];

export const COMMAND_GROUPS: { group: CommandGroup; labelKey: TKey }[] = [
  { group: "navigation", labelKey: "palette.group.navigation" },
  { group: "view", labelKey: "palette.group.view" },
  { group: "workspace", labelKey: "palette.group.workspace" },
  { group: "appearance", labelKey: "palette.group.appearance" },
  { group: "help", labelKey: "palette.group.help" },
];
