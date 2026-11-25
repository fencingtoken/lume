import { useEffect, useRef, useState, type CSSProperties } from "react";
import { GitBranch, Search } from "lucide-react";
import { clampSplitRatio, rootsOf, useAppStore } from "@/store/appStore";
import { useThemeSync } from "@/app/useTheme";
import { useGlobalShortcuts } from "@/app/shortcuts";
import { TitleBar } from "@/app/layout/TitleBar";
import { ActivityRail } from "@/app/layout/ActivityRail";
import { Sidebar } from "@/app/layout/Sidebar";
import { StatusBar } from "@/app/layout/StatusBar";
import { TabBar } from "@/features/tabs/TabBar";
import { ViewerPane } from "@/features/viewer/ViewerPane";
import { SplitPane } from "@/features/viewer/SplitPane";
import { EmptyViewer } from "@/features/viewer/EmptyViewer";
import { CachedViewerLayer, useTextViewerCache } from "@/features/viewer/ViewerCache";
import { Welcome } from "@/features/workspace/Welcome";
import { WorkspaceCreateDialog } from "@/features/workspace/WorkspaceCreateDialog";
import { OutlinePanel } from "@/features/outline/OutlinePanel";
import { CommandPalette } from "@/features/command/CommandPalette";
import { QuickOpen } from "@/features/search/QuickOpen";
import { SettingsModal } from "@/features/settings/SettingsModal";
import { ShortcutsModal } from "@/features/settings/ShortcutsModal";
import { TerminalPanel } from "@/features/terminal/TerminalPanel";
import { Logo } from "@/ui/Logo";
import type { FsChangeEvent } from "@/types";
import { isMarkdownPath } from "@/lib/language";
import { isCodeSymbolPath } from "@/features/viewer/code/symbols";
import { isTauri } from "@/lib/platform";
import { translate, useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { flushPendingDrafts } from "@/lib/drafts";
import { invalidatePrefetchedPaths } from "@/lib/filePrefetch";
import { formatBytes } from "@/lib/format";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { MOTION, usePresence, useReducedMotion } from "@/hooks/useMotion";
import { trackPointerDrag } from "@/app/pointerDrag";
import type { SidebarView, Tab } from "@/types";

/** Bound for the open-tab list sent to one watcher (MAX_OPEN in file_watcher.rs). */
const WATCH_OPEN_CAP = 500;

/** Sorted absolute file paths shown by the open tabs. */
function openTabPaths(tabs: readonly Tab[]): string[] {
  const paths = new Set<string>();
  for (const { target } of tabs) {
    if (target.kind === "file" || target.kind === "git-diff") {
      paths.add(target.path);
    } else if (target.kind === "file-diff") {
      paths.add(target.left.path);
      paths.add(target.right.path);
    }
  }
  return Array.from(paths).sort();
}

/**
 * A standalone file workspace has no folder tree, search index or git status.
 * Instead of faking those panes, show one calm, actionable empty state.
 */
function FileWorkspacePane({ view }: { view: Exclude<SidebarView, "files"> }) {
  const t = useT();
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  return (
    <div className="explorer">
      <div className="explorer-body">
        <div className="explorer-body__center">
          <EmptyState
            icon={view === "git" ? GitBranch : Search}
            title={t("open.paneUnavailableTitle")}
            description={t("open.paneUnavailableDesc")}
            action={
              <Button variant="soft" size="sm" onClick={() => setSidebarView("files")}>
                {t("open.paneShowFiles")}
              </Button>
            }
          />
        </div>
      </div>
    </div>
  );
}

/** Formats shared by the rendered split attributes and the live drag writes. */
const splitPercent = (ratio: number) => (ratio * 100).toFixed(2) + "%";
const splitRatioAttr = (ratio: number) => ratio.toFixed(3);

/** Live divider position during a drag, mirroring what render would write. */
function applySplitRatio(viewer: HTMLElement, splitter: HTMLElement | null, ratio: number): void {
  viewer.style.setProperty("--split-percent", splitPercent(ratio));
  viewer.dataset.splitRatio = splitRatioAttr(ratio);
  if (!splitter) return;
  splitter.dataset.splitRatio = splitRatioAttr(ratio);
  splitter.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
}

/** Upper bound for the final state save on quit: generous, since a few MB of
 * drafts can take a while, but a hung save must not block quitting forever. */
const FINAL_SAVE_TIMEOUT_MS = 10_000;

export default function App() {
  const t = useT();
  const init = useAppStore((state) => state.init);
  const booted = useRef(false);
  // Watched root -> the filter last sent to its watcher (see the watcher effect).
  const watchedPaths = useRef<Map<string, string>>(new Map());
  const [sidebarWidth, setSidebarWidth] = useState(288);
  const [resizing, setResizing] = useState(false);
  // After the width transition finishes, remove the closed rail from layout
  // entirely so no child can leave a blank column behind.
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(260);
  const [resizingTerminal, setResizingTerminal] = useState(false);
  // Resize handles write the live size straight to these elements (see
  // pointerDrag.ts), so a drag never re-renders the shell on pointermove.
  // React state, the store and localStorage only get the value on release.
  const sidebarRef = useRef<HTMLElement | null>(null);
  const terminalRef = useRef<HTMLElement | null>(null);
  const splitRef = useRef<HTMLElement | null>(null);
  const splitterRef = useRef<HTMLDivElement | null>(null);
  const [draggingSplit, setDraggingSplit] = useState(false);
  // At narrow widths the outline is hidden while split so both viewers keep a
  // usable measure (the reader can close the split or resize the window).
  const [narrowViewport, setNarrowViewport] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 1100,
  );

  const hydrated = useAppStore((state) => state.hydrated);
  const bootError = useAppStore((state) => state.bootError);
  const workspaces = useAppStore((state) => state.workspaces);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const terminalOpen = useAppStore((state) => state.terminalOpen);
  // Once opened, the terminal surface stays mounted (hidden) so live PTY
  // sessions survive closing the drawer; only per-tab close kills a shell.
  const [terminalEverOpened, setTerminalEverOpened] = useState(terminalOpen);
  const outlineOpen = useAppStore((state) => state.outlineOpen);
  // Only the settings the shell renders itself: subscribing to the whole object
  // re-rendered the entire tree for unrelated changes (font size, word wrap,
  // every tick of the material opacity slider).
  const sidebarWidthSetting = useAppStore((state) => state.settings.sidebarWidth);
  const terminalHeightSetting = useAppStore((state) => state.settings.terminalHeight);
  const reduceMotionSetting = useAppStore((state) => state.settings.reduceMotion);
  const language = useAppStore((state) => state.settings.language);
  const showOutlineSetting = useAppStore((state) => state.settings.showOutline);
  const outlineWidth = useAppStore((state) => state.settings.outlineWidth);
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const welcomeOpen = useAppStore((state) => state.welcomeOpen);
  const sidebarView = useAppStore((state) => state.sidebarView);
  const workspaceError = useAppStore((state) => state.workspaceError);
  const notice = useAppStore((state) => state.notice);
  const dismissNotice = useAppStore((state) => state.dismissNotice);
  const setWorkspaceError = useAppStore((state) => state.setWorkspaceError);
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const secondaryTabId = useAppStore((state) => state.secondaryTabId);
  const focusedPane = useAppStore((state) => state.focusedPane);
  const splitRatio = useAppStore((state) => state.splitRatio);
  const setFocusedPane = useAppStore((state) => state.setFocusedPane);
  const setSplitRatio = useAppStore((state) => state.setSplitRatio);
  const closeSplit = useAppStore((state) => state.closeSplit);
  const swapPanes = useAppStore((state) => state.swapPanes);
  const requestSaveFocused = useAppStore((state) => state.requestSaveFocused);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const fsNotice = useAppStore((state) => state.fsNotice);
  const dismissFsNotice = useAppStore((state) => state.dismissFsNotice);
  const draftNotice = useAppStore((state) => state.draftNotice);
  const dismissDraftNotice = useAppStore((state) => state.dismissDraftNotice);

  useThemeSync();
  useGlobalShortcuts();

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void init();
  }, [init]);

  // A boot that never resolves used to leave the static logo forever. In dev,
  // reload once (HMR/WebView can be left in a bad state); if it stalls again,
  // surface an actionable error instead of an infinite splash.
  useEffect(() => {
    if (hydrated) {
      try {
        window.sessionStorage.removeItem("lume:boot-auto-reload");
      } catch {
        // Storage can be unavailable; recovery still works without it.
      }
      return;
    }
    const timer = window.setTimeout(() => {
      if (useAppStore.getState().hydrated) return;
      let retried = false;
      try {
        retried = window.sessionStorage.getItem("lume:boot-auto-reload") === "1";
      } catch {
        // Treat unavailable storage as already retried so we do not loop.
        retried = true;
      }
      if (import.meta.env.DEV && !retried) {
        try {
          window.sessionStorage.setItem("lume:boot-auto-reload", "1");
        } catch {
          // Ignore and fall through.
        }
        window.location.reload();
        return;
      }
      useAppStore.setState({
        hydrated: true,
        welcomeOpen: true,
        bootError: translate(useAppStore.getState().settings.language, "boot.stalled"),
      });
    }, 6000);
    return () => window.clearTimeout(timer);
    // `t` is a new function on every render; depending on it re-ran this
    // effect (and its storage write) on every App render.
  }, [hydrated]);

  // Open tab paths for the watchers' exemption lists. Read from the store
  // directly, so opening or switching tabs neither re-renders the shell nor
  // reconfigures a watcher until the set of paths actually changes. A newly
  // opened path is sent at once (a change right after opening must not be
  // filtered out); only removals are debounced, as closing is never urgent.
  const [openPaths, setOpenPaths] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!isTauri) return;
    let timer: number | null = null;
    let sent = new Set<string>();
    const send = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      const paths = openTabPaths(useAppStore.getState().tabs);
      if (paths.length === sent.size && paths.every((path) => sent.has(path))) return;
      sent = new Set(paths);
      setOpenPaths(paths);
    };
    const schedule = () => {
      const paths = openTabPaths(useAppStore.getState().tabs);
      if (paths.some((path) => !sent.has(path))) {
        send();
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(send, 300);
    };
    schedule();
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.tabs !== previous.tabs) schedule();
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  // Keep one read-only watcher per available workspace. Deriving the desired set
  // from the workspace list makes init, add, remove and "folder unavailable"
  // transitions idempotent: only the diff starts or stops a native watcher.
  useEffect(() => {
    if (!isTauri || !hydrated) return;
    // One watcher per *root*: a multi-root group watches every folder it owns,
    // and two workspaces sharing a folder share the same single watcher.
    // Each watcher drops what its tree hides: the same patterns the tree lists
    // with (settings + the workspace's own), unless ignored files are shown.
    // A folder shared by two workspaces keeps only the patterns both hide, so
    // a change visible in either tree still arrives.
    const wanted = new Map<string, string[]>();
    const want = (path: string, ignore: string[]) => {
      const previous = wanted.get(path);
      wanted.set(path, previous ? previous.filter((pattern) => ignore.includes(pattern)) : ignore);
    };
    for (const item of workspaces) {
      const ignore = [...ignorePatterns, ...(item.ignore ?? [])];
      const roots = rootsOf(item);
      if (roots.length > 0) {
        for (const root of roots) {
          if (root.available !== false) want(root.path, ignore);
        }
      } else if (item.available !== false) {
        want(item.path, ignore);
      }
    }
    for (const path of Array.from(watchedPaths.current.keys())) {
      if (wanted.has(path)) continue;
      watchedPaths.current.delete(path);
      void api.fsWatchStop(path).catch(() => undefined);
    }
    for (const [path, ignore] of wanted) {
      // Open tabs below this root report even when a rule hides them.
      const prefix = path.endsWith("/") ? path : path + "/";
      const open = openPaths.filter((item) => item.startsWith(prefix)).slice(0, WATCH_OPEN_CAP);
      const filterKey = (showIgnored ? "1" : "0") + ignore.join("\u0000") + "\u0001" + open.join("\u0000");
      const sent = watchedPaths.current.get(path);
      if (sent === filterKey) continue;
      watchedPaths.current.set(path, filterKey);
      if (sent === undefined) {
        void api.fsWatchStart(path, ignore, showIgnored, open).catch(() => {
          watchedPaths.current.delete(path);
        });
      } else {
        // The tree re-lists on its own when these settings change; the watcher
        // only needs the new filter, without a restart.
        void api.fsWatchConfigure(path, ignore, showIgnored, open).catch(() => undefined);
      }
    }
  }, [workspaces, hydrated, ignorePatterns, showIgnored, openPaths]);

  useEffect(() => {
    const watched = watchedPaths.current;
    return () => {
      for (const path of watched.keys()) void api.fsWatchStop(path).catch(() => undefined);
      watched.clear();
    };
  }, []);

  // External changes arrive as a native event in the desktop app and as a
  // CustomEvent in the browser mock, so the e2e suite can drive the same action.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const apply = (payload: FsChangeEvent | null | undefined) => {
      if (!payload || typeof payload.workspace !== "string" || !Array.isArray(payload.paths)) return;
      // Tabs remount to reload below; they must read the disk again instead of
      // consuming a navigation prefetch taken before this change.
      invalidatePrefetchedPaths(payload.paths.filter((path): path is string => typeof path === "string"));
      useAppStore.getState().applyFsChange(payload);
    };
    const onMockEvent = (event: Event) => {
      apply((event as CustomEvent<FsChangeEvent>).detail);
    };
    window.addEventListener("lume:fs-change", onMockEvent as EventListener);
    if (isTauri) {
      void (async () => {
        try {
          const { listen } = await import("@tauri-apps/api/event");
          const stop = await listen<FsChangeEvent>("lume://fs-change", (event) =>
            apply(event.payload),
          );
          if (disposed) stop();
          else unlisten = stop;
        } catch {
          // Watching is an enhancement; manual refresh still works.
        }
      })();
    }
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("lume:fs-change", onMockEvent as EventListener);
    };
  }, []);

  useEffect(() => {
    if (fsNotice === null) return;
    const timer = window.setTimeout(() => dismissFsNotice(), 2000);
    return () => window.clearTimeout(timer);
  }, [fsNotice, dismissFsNotice]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => dismissNotice(), 2800);
    return () => window.clearTimeout(timer);
  }, [notice, dismissNotice]);

  // Draft recovery / overflow toast: "restored" is informational, overflow
  // warns that some unsaved text will not survive a restart.
  useEffect(() => {
    if (!draftNotice) return;
    const timer = window.setTimeout(
      () => dismissDraftNotice(),
      draftNotice.kind === "restored" ? 4500 : 9000,
    );
    return () => window.clearTimeout(timer);
  }, [draftNotice, dismissDraftNotice]);

  useEffect(() => {
    setSidebarWidth(sidebarWidthSetting);
  }, [sidebarWidthSetting]);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = reduceMotionSetting ? "true" : "false";
  }, [reduceMotionSetting]);

  useEffect(() => {
    setTerminalHeight(terminalHeightSetting);
  }, [terminalHeightSetting]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 1099px)");
    const update = () => setNarrowViewport(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (sidebarOpen) {
      setSidebarHidden(false);
      return;
    }
    const timer = window.setTimeout(() => setSidebarHidden(true), 280);
    return () => window.clearTimeout(timer);
  }, [sidebarOpen]);

  // The material opacity is a pure CSS variable: follow the store directly so a
  // drag on the Settings slider never re-renders the shell.
  useEffect(() => {
    const apply = (value: number) =>
      document.documentElement.style.setProperty("--material-alpha", String(value));
    apply(useAppStore.getState().settings.materialOpacity);
    return useAppStore.subscribe((state, previous) => {
      if (state.settings.materialOpacity !== previous.settings.materialOpacity) {
        apply(state.settings.materialOpacity);
      }
    });
  }, []);

  useEffect(() => {
    if (terminalOpen) setTerminalEverOpened(true);
  }, [terminalOpen]);

  useEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
    // The native macOS menu is rebuilt in the selected UI language.
    if (isTauri && hydrated) {
      void api.setAppLanguage(language).catch(() => undefined);
    }
  }, [language, hydrated]);

  // The drag start values; read by the drag effects without re-subscribing.
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const terminalHeightRef = useRef(terminalHeight);
  terminalHeightRef.current = terminalHeight;

  useEffect(() => {
    if (!resizingTerminal) return;
    const start = terminalHeightRef.current;
    let live = start;
    return trackPointerDrag({
      cursor: "row-resize",
      onMove: (event) => {
        live = Math.round(Math.min(620, Math.max(140, window.innerHeight - event.clientY - 26)));
        const section = terminalRef.current;
        if (!section) return;
        section.style.height = live + "px";
        section.style.setProperty("--terminal-height", live + "px");
      },
      onEnd: () => {
        setResizingTerminal(false);
        if (live === start) return;
        setTerminalHeight(live);
        updateSettings({ terminalHeight: live });
      },
    });
  }, [resizingTerminal, updateSettings]);

  useEffect(() => {
    const handleMenu = (payload: string) => {
      const state = useAppStore.getState();
      switch (payload) {
        case "open-file":
          void state.openFileInteractive();
          break;
        case "open-workspace-file":
          void state.openWorkspaceFileInteractive();
          break;
        case "open-folder":
          void state.addWorkspaceInteractive();
          break;
        case "open-folder-as-workspace":
          void state.openFolderAsWorkspaceInteractive();
          break;
        case "refresh":
          state.refreshWorkspace();
          break;
        case "save":
          // The focused split pane owns the save command.
          state.requestSaveFocused();
          break;
        case "save-all":
          state.requestSaveAll();
          break;
        case "undo":
        case "redo": {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active.closest(".cm-editor")) {
            window.dispatchEvent(
              new CustomEvent("lume:editor-command", { detail: payload }),
            );
          } else {
            // Native inputs/textareas still use WebKit's undo manager.
            document.execCommand(payload);
          }
          break;
        }
        case "toggle-sidebar":
          state.toggleSidebar();
          break;
        case "toggle-outline":
          state.toggleOutline();
          break;
        case "shortcuts":
          state.setShortcutsOpen(true);
          break;
        default:
          break;
      }
    };
    // The browser mock has no native menu; Playwright drives the same handler
    // through a CustomEvent so menu wiring is covered outside the desktop build.
    const onMockMenu = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string") handleMenu(detail);
    };
    window.addEventListener("lume:menu", onMockMenu as EventListener);
    if (!isTauri) {
      return () => window.removeEventListener("lume:menu", onMockMenu as EventListener);
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const stop = await listen<string>("lume://menu", (event) => handleMenu(event.payload));
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Native menu events are an enhancement; JS shortcuts still work.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("lume:menu", onMockMenu as EventListener);
    };
  }, []);

  useEffect(() => {
    if (!workspaceError) return;
    const timer = window.setTimeout(() => setWorkspaceError(null), 8000);
    return () => window.clearTimeout(timer);
  }, [workspaceError, setWorkspaceError]);

  useEffect(() => {
    if (!isTauri) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    // A second quit request (Dock "Quit" twice, ⌘Q during the prompt) joins
    // the running close flow instead of opening another prompt.
    let closing = false;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const current = getCurrentWindow();
        const stop = await current.onCloseRequested(async (event) => {
          event.preventDefault();
          if (closing) return;
          closing = true;
          const state = useAppStore.getState();
          // Unsaved edits are never dropped silently on quit.
          if (state.tabs.some((tab) => tab.dirty)) {
            const { confirm } = await import("@tauri-apps/plugin-dialog");
            const confirmed = await confirm(translate(state.settings.language, "edit.unsavedQuit"), {
              title: "Lume",
              kind: "warning",
              okLabel: translate(state.settings.language, "common.confirm"),
              cancelLabel: translate(state.settings.language, "common.cancel"),
            });
            if (!confirmed) {
              closing = false;
              return;
            }
          }
          try {
            // Flush any debounced editor text before the forced persist so a
            // quit right after typing still restores the last keystrokes.
            flushPendingDrafts();
            // Wait for the final save (it queues behind any save in flight);
            // the bound only keeps a hung save from blocking the quit.
            await Promise.race([
              useAppStore.getState().persistNow(true),
              new Promise((resolve) => window.setTimeout(resolve, FINAL_SAVE_TIMEOUT_MS)),
            ]);
          } finally {
            await current.destroy();
          }
        });
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Closing without persistence is better than blocking the close.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Divider drag: pointer position relative to the viewers container, with the
  // secondary pane's share clamped to 25–75%. The live ratio is written to the
  // DOM; the store (and localStorage) receive it once, on release.
  const splitRatioRef = useRef(splitRatio);
  splitRatioRef.current = splitRatio;

  useEffect(() => {
    if (!draggingSplit) return;
    let live = splitRatioRef.current;
    return trackPointerDrag({
      cursor: "col-resize",
      onMove: (event) => {
        const element = splitRef.current;
        if (!element) return;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0) return;
        live = clampSplitRatio((rect.right - event.clientX) / rect.width);
        applySplitRatio(element, splitterRef.current, live);
      },
      onEnd: () => {
        setDraggingSplit(false);
        setSplitRatio(live);
      },
    });
  }, [draggingSplit, setSplitRatio]);

  useEffect(() => {
    if (!resizing) return;
    const start = sidebarWidthRef.current;
    let live = start;
    return trackPointerDrag({
      cursor: "col-resize",
      onMove: (event) => {
        // Closing the sidebar mid-drag (⌘B) must not paint it open again.
        if (!useAppStore.getState().sidebarOpen) return;
        live = Math.round(Math.min(460, Math.max(220, event.clientX - 50)));
        const aside = sidebarRef.current;
        if (!aside) return;
        aside.style.width = live + "px";
        aside.style.setProperty("--sidebar-width", live + "px");
      },
      onEnd: () => {
        setResizing(false);
        if (live === start) return;
        setSidebarWidth(live);
        updateSettings({ sidebarWidth: live });
      },
    });
  }, [resizing, updateSettings]);

  const workspace = workspaces.find((item) => item.id === activeWorkspaceId) ?? null;
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  // The store normalises the split on every mutation; this guard keeps the
  // first render after a race from ever mounting a duplicate or missing tab.
  const secondaryTab =
    secondaryTabId && secondaryTabId !== activeTabId
      ? (tabs.find((tab) => tab.id === secondaryTabId) ?? null)
      : null;
  // Outline and save-from-menu follow the focused pane.
  const focusedTab = focusedPane === "secondary" && secondaryTab ? secondaryTab : activeTab;
  const activeFilePath = focusedTab?.target.kind === "file" ? focusedTab.target.path : null;
  const splitOpen = !(welcomeOpen || !workspace) && Boolean(secondaryTab);
  const showOutline =
    outlineOpen &&
    !welcomeOpen &&
    showOutlineSetting &&
    // Narrow windows give the two viewers the outline's space instead.
    !(splitOpen && narrowViewport) &&
    activeFilePath !== null &&
    (isMarkdownPath(activeFilePath) || isCodeSymbolPath(activeFilePath));

  // Recently used code/Markdown viewers stay mounted (visible or hidden) so a
  // tab switch never re-reads a file or rebuilds the CodeMirror/Markdown DOM.
  // The cache expires entries on tab close, workspace switch and when a target
  // disappears (see useTextViewerCache), and caps itself at four viewers.
  const viewerCache = useTextViewerCache({
    tabs,
    activeTabId,
    secondaryTabId,
    workspaceId: activeWorkspaceId,
  });
  // Pane bodies and the hidden pool are plain DOM targets. Cached layers are
  // moved between them imperatively (see ViewerCache), never re-parented by
  // React, so a viewer instance survives a switch between panes and the pool.
  const [primaryBody, setPrimaryBody] = useState<HTMLDivElement | null>(null);
  const [secondaryBody, setSecondaryBody] = useState<HTMLDivElement | null>(null);
  const [viewerPool, setViewerPool] = useState<HTMLDivElement | null>(null);

  // Drawers keep their DOM for one exit beat; only App-level state coordinates it.
  const terminal = usePresence(terminalOpen, MOTION.terminalExit);
  const outline = usePresence(showOutline && workspace !== null, MOTION.outlineExit);
  const reducedMotion = useReducedMotion();

  // Theme crossfade on chrome only (base.css excludes code/Markdown text).
  useEffect(() => {
    if (reducedMotion) return;
    const root = document.documentElement;
    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (!root.dataset.theme) return;
      root.classList.add("lm-theme-transition");
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        root.classList.remove("lm-theme-transition");
        timer = null;
      }, 320);
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
      root.classList.remove("lm-theme-transition");
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (!focusedTab || focusedTab.target.kind === "commit") {
      document.title = "Lume";
      return;
    }
    const name = focusedTab.target.kind === "file" ? focusedTab.target.path.split(/[\\/]/).pop() : focusedTab.title + " · Diff";
    document.title = name ? name + " — Lume" : "Lume";
  }, [focusedTab]);

  if (!hydrated) {
    return (
      <div className="boot-screen">
        <Logo size={54} />
        <div className="boot-screen__name">Lume</div>
        <div className="boot-screen__hint">…</div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="boot-screen">
        <Logo size={48} />
        <div className="boot-screen__name">Lume</div>
        <p className="boot-screen__error">{bootError}</p>
        <button className="lm-btn lm-btn--soft" type="button" onClick={() => window.location.reload()}>
          {t("common.reload")}
        </button>
      </div>
    );
  }

  const showWelcome = welcomeOpen || !workspace;
  const primaryFocused = !splitOpen || focusedPane === "primary";
  // Only the visible slots receive a cached layer; the rest stay parked in the
  // hidden pool. The welcome screen covers the stage, so every layer hides then.
  const primaryCacheId = showWelcome ? null : viewerCache.primaryId;
  const secondaryCacheId = showWelcome || !splitOpen ? null : viewerCache.secondaryId;
  const cacheHostFor = (id: string): HTMLDivElement | null =>
    id === primaryCacheId ? primaryBody : id === secondaryCacheId ? secondaryBody : null;
  const cacheActiveFor = (id: string): boolean =>
    id === primaryCacheId
      ? primaryFocused
      : id === secondaryCacheId
        ? focusedPane === "secondary"
        : false;

  return (
    <div
      className="app"
      data-resizing={resizing ? "true" : "false"}
      data-resizing-terminal={resizingTerminal ? "true" : "false"}
      data-resizing-split={draggingSplit ? "true" : "false"}
    >
      <TitleBar />
      <div className="app-body">
        <ActivityRail />
        <aside
          className="app-sidebar"
          ref={sidebarRef}
          style={{
            width: sidebarOpen ? sidebarWidth : 0,
            display: sidebarHidden ? "none" : undefined,
            "--sidebar-width": sidebarWidth + "px",
          } as CSSProperties}
          data-closed={sidebarOpen ? "false" : "true"}
          aria-hidden={!sidebarOpen}
        >
          {workspace?.kind === "file" && workspace.entryFile && sidebarView !== "files" ? (
            <FileWorkspacePane view={sidebarView} />
          ) : (
            <Sidebar />
          )}
        </aside>
        {sidebarOpen ? (
          <div
            className="app-resizer"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={(event) => {
              event.preventDefault();
              setResizing(true);
            }}
          />
        ) : null}
        <main className="app-main">
          <TabBar />
          <section
            className="app-viewer"
            ref={splitRef}
            data-split={splitOpen ? "true" : "false"}
            data-split-ratio={splitRatioAttr(splitRatio)}
            data-focused-pane={splitOpen ? focusedPane : "primary"}
            style={{ "--split-percent": splitPercent(splitRatio) } as CSSProperties}
            // Cached viewers live in portals, so a click inside the visible
            // layer never reaches the pane's own React capture handler. Resolve
            // the focused pane from the DOM ancestor instead.
            onPointerDownCapture={(event) => {
              if (!splitOpen) return;
              const pane = (event.target as HTMLElement | null)?.closest?.("[data-pane]");
              const name = pane instanceof HTMLElement ? pane.dataset.pane : undefined;
              if (name === "primary" || name === "secondary") setFocusedPane(name);
            }}
          >
            <div
              className={
                "app-viewer__pane app-viewer__pane--primary" + (primaryFocused ? " is-focused" : "")
              }
              data-pane="primary"
              data-tab-id={activeTab?.id ?? ""}
              onPointerDownCapture={() => {
                if (splitOpen) setFocusedPane("primary");
              }}
            >
              <div className="app-viewer__pane-body" ref={setPrimaryBody}>
                {showWelcome ? (
                  <Welcome />
                ) : activeTab ? (
                  primaryCacheId ? null : (
                    // Remount on an external file change so the viewer re-reads
                    // from disk; readers restore their saved position on mount.
                    <ViewerPane
                      key={activeTab.id + ":" + (activeTab.reloadToken ?? 0)}
                      tab={activeTab}
                      workspace={workspace}
                      active={primaryFocused}
                    />
                  )
                ) : (
                  <EmptyViewer workspace={workspace} />
                )}
              </div>
            </div>
            {splitOpen && secondaryTab && workspace ? (
              <>
                <div
                  ref={splitterRef}
                  className={"app-splitter" + (draggingSplit ? " is-dragging" : "")}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("split.resizeHint")}
                  aria-valuemin={25}
                  aria-valuemax={75}
                  aria-valuenow={Math.round(splitRatio * 100)}
                  title={t("split.resizeHint")}
                  tabIndex={0}
                  data-split-ratio={splitRatioAttr(splitRatio)}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setDraggingSplit(true);
                  }}
                  onDoubleClick={() => setSplitRatio(0.5)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    // Moving the divider left widens the secondary pane.
                    setSplitRatio(splitRatio + (event.key === "ArrowLeft" ? 0.02 : -0.02));
                  }}
                />
                <SplitPane
                  key={secondaryTab.id + ":" + (secondaryTab.reloadToken ?? 0)}
                  tab={secondaryTab}
                  workspace={workspace}
                  active={focusedPane === "secondary"}
                  onFocus={() => setFocusedPane("secondary")}
                  onSwap={swapPanes}
                  onClose={closeSplit}
                  bodyRef={setSecondaryBody}
                  showViewer={secondaryCacheId === null}
                />
              </>
            ) : null}
            {/* Hidden cache layers. Zero-size + absolute, so they never take
                part in layout; each layer is display:none, aria-hidden and
                inert while parked here. */}
            <div
              className="viewer-cache"
              ref={setViewerPool}
              aria-hidden="true"
              data-viewer-cache="pool"
            >
              {workspace
                ? viewerCache.ids.map((id) => {
                    const tab = viewerCache.tabsById.get(id);
                    if (!tab) return null;
                    return (
                      <CachedViewerLayer
                        key={id}
                        tab={tab}
                        workspace={workspace}
                        active={cacheActiveFor(id)}
                        host={cacheHostFor(id)}
                        pool={viewerPool}
                      />
                    );
                  })
                : null}
            </div>
          </section>
        </main>
        {outline.mounted && workspace ? (
          <aside
            className={"app-outline" + (outline.closing ? " is-closing" : "")}
            style={{ width: outlineWidth, "--outline-width": outlineWidth + "px" } as CSSProperties}
          >
            <OutlinePanel />
          </aside>
        ) : null}
      </div>
      {terminalEverOpened ? (
        <>
          {terminal.mounted ? (
            <div
              className={"app-terminal-resizer" + (terminal.closing ? " is-closing" : "")}
              role="separator"
              aria-orientation="horizontal"
              title={t("terminal.resizeHint")}
              onPointerDown={(event) => {
                if (terminal.closing) return;
                event.preventDefault();
                setResizingTerminal(true);
              }}
            />
          ) : null}
          <section
            className={"app-terminal" + (terminal.closing ? " is-closing" : "")}
            ref={terminalRef}
            style={
              {
                height: terminalHeight,
                "--terminal-height": terminalHeight + "px",
                // Hidden, not unmounted: the PTY keeps running, reopening refits.
                display: terminal.mounted ? undefined : "none",
              } as CSSProperties
            }
            data-hidden={terminal.mounted ? "false" : "true"}
            aria-hidden={!terminalOpen}
          >
            <TerminalPanel visible={terminalOpen} />
          </section>
        </>
      ) : null}
      <StatusBar workspace={workspace} activeTab={activeTab} />
      <CommandPalette />
      <QuickOpen />
      <SettingsModal />
      <WorkspaceCreateDialog />
      <ShortcutsModal />
      {workspaceError ? (
        <div className="app-toast" role="alert">
          <span className="app-toast__text">{workspaceError}</span>
          <button type="button" className="app-toast__close" onClick={() => setWorkspaceError(null)} aria-label={t("common.close")}>
            ×
          </button>
        </div>
      ) : null}
      {notice ? (
        <div
          className="app-toast"
          style={workspaceError ? { bottom: "calc(var(--statusbar-h) + 58px)" } : undefined}
          role="status"
          aria-live="polite"
        >
          <span className="app-toast__text">
            {notice.kind === "workspace-opened"
              ? notice.skipped > 0
                ? t("open.openedWorkspaceSkipped", { count: notice.count, skipped: notice.skipped })
                : t("open.openedWorkspace", { count: notice.count })
              : notice.skipped > 0
                ? t("open.openedFoldersSkipped", { count: notice.count, skipped: notice.skipped })
                : t("open.openedFolders", { count: notice.count })}
          </span>
          <button
            type="button"
            className="app-toast__close"
            onClick={() => dismissNotice()}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
      ) : null}
      {fsNotice !== null ? (
        <div
          className="app-toast"
          // Stack above a workspace error toast so a failed read never hides it.
          style={workspaceError ? { bottom: "calc(var(--statusbar-h) + 58px)" } : undefined}
          role="status"
          aria-live="polite"
          title={t("watch.updatedHint")}
        >
          <span className="app-toast__text">{t("watch.updated")}</span>
          <button
            type="button"
            className="app-toast__close"
            onClick={() => dismissFsNotice()}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
      ) : null}
      {draftNotice ? (
        <div
          className="app-toast app-toast--draft"
          // Keep clear of the error / notice / watcher toasts at the same edge.
          style={
            workspaceError || notice || fsNotice !== null
              ? { bottom: "calc(var(--statusbar-h) + 58px)" }
              : undefined
          }
          role="status"
          aria-live="polite"
        >
          <span className="app-toast__text">
            {draftNotice.kind === "restored"
              ? t("edit.draftRestoredCount", { count: draftNotice.count })
              : draftNotice.kind === "size"
                ? t("edit.draftTooLarge", {
                    count: draftNotice.count,
                    size: formatBytes(draftNotice.limit),
                  })
                : t("edit.draftTooMuch", {
                    count: draftNotice.count,
                    size: formatBytes(draftNotice.limit),
                  })}
          </span>
          <button
            type="button"
            className="app-toast__close"
            onClick={() => dismissDraftNotice()}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}