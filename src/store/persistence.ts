import type {
  AppSettings,
  DraftNotice,
  PersistedDraft,
  PersistedSession,
  Tab,
  Workspace,
} from "@/types";
import { DEFAULT_SESSION, DEFAULT_SETTINGS } from "@/lib/defaults";
import { normalizeUiTextSize } from "@/lib/uiTextSize";
import { normalizeUiZoom } from "@/lib/uiZoom";
import { normalizeSystemDarkTheme, normalizeSystemLightTheme } from "@/lib/theme";
import {
  DRAFT_MAX_BYTES,
  DRAFT_TOTAL_MAX_BYTES,
  draftByteLength,
  draftKeyFor,
  normalizePersistedDrafts,
  tabDraftKey,
} from "@/lib/drafts";
import { keepsScheduledWrite } from "@/store/storeHelpers";
import type { AppState } from "@/store/appState";
import { appStore } from "@/store/storeAccess";
import { pathOwnerIn, rootsOf } from "@/store/workspaceRoots";

export const emptySession = (): PersistedSession => ({ ...DEFAULT_SESSION, tabs: [], activeTabByWorkspace: {}, expanded: {}, reading: {} });

export function sanitizeSettings(settings: AppSettings): AppSettings {
  const themes = ["system", "paper", "linen", "ink", "slate"];
  const fonts = ["jetbrains", "system-mono", "menlo"];
  const clamp = (value: unknown, min: number, max: number, fallback: number) => {
    const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  };
  // A damaged state file may hold any JSON; non-booleans fall back to defaults.
  const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  return {
    ...settings,
    theme: themes.includes(settings.theme) ? settings.theme : DEFAULT_SETTINGS.theme,
    systemLightTheme: normalizeSystemLightTheme(settings.systemLightTheme),
    systemDarkTheme: normalizeSystemDarkTheme(settings.systemDarkTheme),
    language: settings.language === "en" ? "en" : "zh",
    codeFontSize: clamp(settings.codeFontSize, 11, 20, DEFAULT_SETTINGS.codeFontSize),
    docFontSize: clamp(settings.docFontSize, 13, 22, DEFAULT_SETTINGS.docFontSize),
    codeFontFamily: fonts.includes(settings.codeFontFamily) ? settings.codeFontFamily : DEFAULT_SETTINGS.codeFontFamily,
    docWidth:
      settings.docWidth === "wide" || settings.docWidth === "full" ? settings.docWidth : "narrow",
    materialOpacity:
      typeof settings.materialOpacity === "number" && Number.isFinite(settings.materialOpacity)
        ? Math.min(1, Math.max(0.45, settings.materialOpacity))
        : DEFAULT_SETTINGS.materialOpacity,
    tabBarMode: settings.tabBarMode === "wrap" ? "wrap" : "scroll",
    sidebarWidth: clamp(settings.sidebarWidth, 220, 460, DEFAULT_SETTINGS.sidebarWidth),
    outlineWidth: clamp(settings.outlineWidth, 180, 360, DEFAULT_SETTINGS.outlineWidth),
    ignorePatterns: Array.isArray(settings.ignorePatterns)
      ? settings.ignorePatterns.filter((pattern): pattern is string => typeof pattern === "string")
      : DEFAULT_SETTINGS.ignorePatterns,
    editableText:
      typeof settings.editableText === "boolean" ? settings.editableText : DEFAULT_SETTINGS.editableText,
    markdownDefaultMode:
      settings.markdownDefaultMode === "edit" || settings.markdownDefaultMode === "split"
        ? settings.markdownDefaultMode
        : "preview",
    markdownEditStyle: settings.markdownEditStyle === "plain" ? "plain" : "live",
    uiZoom: normalizeUiZoom(settings.uiZoom),
    uiTextSize: normalizeUiTextSize(settings.uiTextSize),
    terminalFontSize: clamp(settings.terminalFontSize, 11, 20, DEFAULT_SETTINGS.terminalFontSize),
    // Same limits as dragging the terminal panel edge (usePanelResize).
    terminalHeight: clamp(settings.terminalHeight, 140, 620, DEFAULT_SETTINGS.terminalHeight),
    wordWrap: flag(settings.wordWrap, DEFAULT_SETTINGS.wordWrap),
    lineNumbers: flag(settings.lineNumbers, DEFAULT_SETTINGS.lineNumbers),
    diffIgnoreWhitespace: flag(settings.diffIgnoreWhitespace, DEFAULT_SETTINGS.diffIgnoreWhitespace),
    docTableWrap: flag(settings.docTableWrap, DEFAULT_SETTINGS.docTableWrap),
    showOutline: flag(settings.showOutline, DEFAULT_SETTINGS.showOutline),
    showIgnored: flag(settings.showIgnored, DEFAULT_SETTINGS.showIgnored),
    explorerAutoReveal: flag(settings.explorerAutoReveal, DEFAULT_SETTINGS.explorerAutoReveal),
    reduceMotion: flag(settings.reduceMotion, DEFAULT_SETTINGS.reduceMotion),
    autoRefresh: flag(settings.autoRefresh, DEFAULT_SETTINGS.autoRefresh),
    autoCheckUpdates: flag(settings.autoCheckUpdates, DEFAULT_SETTINGS.autoCheckUpdates),
    skippedUpdateVersion:
      typeof settings.skippedUpdateVersion === "string" ? settings.skippedUpdateVersion.slice(0, 64) : "",
    lastUpdateCheckAt:
      typeof settings.lastUpdateCheckAt === "number" && Number.isFinite(settings.lastUpdateCheckAt) && settings.lastUpdateCheckAt > 0
        ? settings.lastUpdateCheckAt
        : 0,
  };
}

/**
 * Write-scheduling state shared by schedulePersist and the session slice
 * (init, persistNow). One mutable object, because an imported `let` binding
 * cannot be reassigned by the importing module.
 */
export const persistState = {
  timer: null as number | null,
  /** Deadline (ms epoch) and requested delay of the scheduled write. */
  dueAt: 0,
  delay: 0,
  pending: false,
  /**
   * Set once init() has applied the saved session. Until then the store holds
   * defaults, and writing them (a shortcut or quit while a slow volume delays the
   * boot, a boot that failed) would replace the saved workspaces and tabs.
   */
  sessionLoaded: false,
  saveChain: Promise.resolve() as Promise<void>,
};

const PERSIST_DELAY = 700;

/** Typing is bursty, so an unsaved draft gets a shorter quiet period (~400 ms). */
export const DRAFT_PERSIST_DELAY = 400;

/** Clearing a draft must reach the state file quickly so a crash cannot resurrect it. */
export const DRAFT_FLUSH_DELAY = 60;

/** Most recent draft edit per runtime tab id, used for `updatedAt` in the payload. */
export const draftEditedAt: Record<string, number> = {};

let draftNoticeKey: string | null = null;

export function schedulePersist(delay = PERSIST_DELAY): void {
  persistState.pending = true;
  const due = Date.now() + delay;
  if (persistState.timer !== null) {
    // A 60 ms draft flush must not wait for a later 700 ms UI-state request.
    if (keepsScheduledWrite({ delay: persistState.delay, dueAt: persistState.dueAt }, delay, due)) return;
    window.clearTimeout(persistState.timer);
  }
  persistState.dueAt = due;
  persistState.delay = delay;
  persistState.timer = window.setTimeout(() => {
    persistState.timer = null;
    void appStore().getState().persistNow();
  }, delay);
}

/**
 * Publish a draft toast at most once per distinct payload. Dismissing it does
 * not make the next persist show it again; a changed overflow count does.
 */
export function publishDraftNotice(notice: DraftNotice): void {
  const key = notice.kind + ":" + notice.count + ":" + ("limit" in notice ? notice.limit : "");
  if (key === draftNoticeKey) return;
  draftNoticeKey = key;
  appStore().setState({ draftNotice: notice });
}

/** Drop drafts for tabs that are gone so unsaved text never leaks or grows forever. */
export function withoutDrafts(drafts: Record<string, string>, ids: Iterable<string>): Record<string, string> {
  let next: Record<string, string> | null = null;
  for (const id of ids) {
    if (!(id in drafts)) continue;
    if (!next) next = { ...drafts };
    delete next[id];
  }
  return next ?? drafts;
}

/** True when `path` still belongs to a workspace whose owning root is available. */
function draftOwnerAvailable(workspace: Workspace, path: string): boolean {
  if (workspace.available === false) return false;
  const owner = pathOwnerIn(workspace, path);
  if (!owner) return false;
  const root = rootsOf(workspace).find(
    (item) => item.path === owner.rootPath || item.id === owner.rootPath,
  );
  return !root || root.available !== false;
}

interface DraftHydration {
  tabs: Tab[];
  drafts: Record<string, string>;
  restored: number;
  dropped: number;
}

/**
 * Reattach persisted drafts to restored tabs (task-43). A qualifying draft marks
 * its tab dirty and keeps the recorded mtime so a later save still detects an
 * external change; drafts whose tab/path no longer exists, whose workspace or
 * root is gone, or that exceed the caps are dropped.
 */
export function hydratePersistedDrafts(
  workspaces: Workspace[],
  tabs: Tab[],
  raw: unknown,
): DraftHydration {
  const records = normalizePersistedDrafts(raw);
  if (records.length === 0) return { tabs, drafts: {}, restored: 0, dropped: 0 };
  const byKey = new Map(records.map((record) => [record.key, record]));
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const drafts: Record<string, string> = {};
  let total = 0;
  let restored = 0;
  const nextTabs = tabs.map((tab) => {
    const key = tabDraftKey(tab);
    if (!key) return tab;
    const record = byKey.get(key);
    if (!record) return tab;
    const workspace = byId.get(tab.workspaceId);
    if (!workspace || !draftOwnerAvailable(workspace, record.path)) return tab;
    const bytes = draftByteLength(record.text);
    if (bytes > DRAFT_MAX_BYTES || total + bytes > DRAFT_TOTAL_MAX_BYTES) return tab;
    total += bytes;
    restored += 1;
    drafts[tab.id] = record.text;
    return {
      ...tab,
      dirty: true,
      savedMtime: typeof record.savedMtime === "number" ? record.savedMtime : tab.savedMtime,
    };
  });
  return { tabs: nextTabs, drafts, restored, dropped: records.length - restored };
}

interface DraftPayload {
  drafts: PersistedDraft[];
  skippedSize: number;
  skippedTotal: number;
}

/**
 * Serialize the qualifying drafts of the current state. The active tab is
 * written first so it wins the total cap; oversized drafts are skipped (the
 * in-memory draft survives) and reported through a toast by persistNow.
 */
export function collectPersistedDrafts(
  state: Pick<AppState, "drafts" | "tabs" | "workspaces" | "activeTabId">,
): DraftPayload {
  const byId = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
  const active = state.activeTabId ? state.tabs.find((tab) => tab.id === state.activeTabId) : null;
  const ordered = active ? [active, ...state.tabs.filter((tab) => tab.id !== active.id)] : state.tabs;
  const drafts: PersistedDraft[] = [];
  let total = 0;
  let skippedSize = 0;
  let skippedTotal = 0;
  for (const tab of ordered) {
    const text = state.drafts[tab.id];
    if (typeof text !== "string" || text.length === 0) continue;
    // Only dirty editable-file tabs carry recoverable drafts; preview, diff,
    // commit, image, PDF, Office and media tabs never do.
    if (!tab.dirty || tab.preview) continue;
    if (tab.target.kind !== "file" || !tab.target.path) continue;
    const workspace = byId.get(tab.workspaceId);
    if (!workspace || !draftOwnerAvailable(workspace, tab.target.path)) continue;
    const bytes = draftByteLength(text);
    if (bytes > DRAFT_MAX_BYTES) {
      skippedSize += 1;
      continue;
    }
    if (total + bytes > DRAFT_TOTAL_MAX_BYTES) {
      skippedTotal += 1;
      continue;
    }
    total += bytes;
    drafts.push({
      key: draftKeyFor(tab.workspaceId, "file", tab.target.path),
      workspaceId: tab.workspaceId,
      kind: "file",
      path: tab.target.path,
      tabId: tab.id,
      text,
      savedMtime: tab.savedMtime,
      updatedAt: draftEditedAt[tab.id] ?? Date.now(),
    });
  }
  for (const id of Object.keys(draftEditedAt)) {
    if (!(id in state.drafts)) delete draftEditedAt[id];
  }
  return { drafts, skippedSize, skippedTotal };
}
