import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { Extension } from "@codemirror/state";
import type { Chunk, MergeView as MergeViewType } from "@codemirror/merge";
import type { EditorView as EditorViewType } from "@codemirror/view";
import type { GitHunk, GitHunkOp } from "@/types";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { Spinner } from "@/ui/Spinner";
import { CircleAlert, Space } from "lucide-react";
import { clampCodeSize, whitespaceInsensitiveDiff, type DiffMode } from "./diffModel";
import { buildHunkBars, hunkBarsKey, mountHunkGap } from "./hunkBars";
import { openFind as openEditorFind, searchHabits } from "@/features/viewer/code/editorKeys";
import { useViewerFindTrigger } from "@/features/viewer/shared/useViewerFindTrigger";
import { LineIcon } from "@/ui/icon";

const CODE_FONT_STACKS: Record<string, string> = {
  jetbrains: '"JetBrains Mono Variable", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
  "system-mono": 'ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
  menlo: 'Menlo, "SF Mono", ui-monospace, Consolas, monospace',
};

const SPLIT_RATIO_KEY = "lume.git.splitRatio";
const MIN_SPLIT = 0.25;
const MAX_SPLIT = 0.75;

export interface DiffNavState {
  /**
   * Index of the current change, or -1 before any (0/N). With
   * autoFocusFirstChunk the surface opens on the first change instead.
   */
  index: number;
  count: number;
}

export interface DiffSurfaceHandle {
  nextChange: () => void;
  prevChange: () => void;
  resetSplit: () => void;
  /** 1-based line of the current (or first) change on the new side, if any. */
  currentLine: () => number | null;
  openFind: () => void;
}

interface DiffSurfaceProps {
  original: string;
  modified: string;
  path: string;
  mode: DiffMode;
  className?: string;
  /** Reports the current change cursor so the parent toolbar can render prev/next. */
  onNavChange?: (state: DiffNavState) => void;
  /**
   * Hide whitespace-only changes (git diff -w). Defaults to the
   * diffIgnoreWhitespace setting; pass it to pin a value.
   */
  ignoreWhitespace?: boolean;
  /**
   * Working-tree hunks to offer per-hunk actions on (from useWorktreeHunks).
   * Drawn above their worktree line on the modified side. Ignored while
   * whitespace is hidden: the visible blocks no longer match the real hunks.
   */
  hunks?: readonly GitHunk[];
  onHunkAction?: (hunk: GitHunk, op: GitHunkOp) => void;
  /** Id of the hunk whose action is running; its buttons are disabled. */
  hunkBusyId?: string | null;
  /** Wrap long lines; defaults to the wordWrap setting. */
  wrap?: boolean;
  /**
   * Names of the two compared sides (e.g. "HEAD" and "Working tree"), shown
   * above the columns in split mode. Unified mode has no columns to label.
   */
  sideLabels?: DiffSideLabels;
  /**
   * Open on the first change (1/N, scrolled to it) instead of 0/N. The
   * working-tree diff and the commit detail pass it; comparisons keep 0/N.
   */
  autoFocusFirstChunk?: boolean;
}

export interface DiffSideLabels {
  original: string;
  modified: string;
  /** Longer descriptions for the tooltip. */
  originalTitle?: string;
  modifiedTitle?: string;
}

type Disposable = { destroy: () => void };

type DiffInstance =
  | { mode: "split"; view: MergeViewType }
  | { mode: "unified"; view: EditorViewType };

// Code size and line box in whole pixels: the line height keeps the 1.55
// ratio, rounded so every line starts on a pixel at 1x (13px -> 20px).
// Same metrics as the code viewer (editor.ts): code font size, 1.65 line
// height, and line numbers in the code font at the code size.
const SURFACE_STYLE = (size: number, family: string): CSSProperties =>
  ({
    "--git-code-size": size + "px",
    "--git-code-line": "1.65",
    "--git-code-font": family,
  }) as CSSProperties;

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function clampRatio(value: number): number {
  return Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value));
}

function readSplitRatio(): number {
  try {
    const raw = Number.parseFloat(window.localStorage.getItem(SPLIT_RATIO_KEY) ?? "");
    return Number.isFinite(raw) ? clampRatio(raw) : 0.5;
  } catch {
    return 0.5;
  }
}

function writeSplitRatio(value: number): void {
  try {
    window.localStorage.setItem(SPLIT_RATIO_KEY, String(clampRatio(value)));
  } catch {
    // Persisting the preference is best effort.
  }
}

export const DiffSurface = forwardRef<DiffSurfaceHandle, DiffSurfaceProps>(function DiffSurface(
  {
    original,
    modified,
    path,
    mode,
    className,
    onNavChange,
    ignoreWhitespace: ignoreWhitespaceProp,
    hunks,
    onHunkAction,
    hunkBusyId,
    wrap,
    sideLabels,
    autoFocusFirstChunk = false,
  },
  ref,
) {
  const t = useT();
  const ignoreWhitespaceSetting = useAppStore((state) => state.settings.diffIgnoreWhitespace);
  const ignoreWhitespace = ignoreWhitespaceProp ?? Boolean(ignoreWhitespaceSetting);
  // Per-hunk actions need the real hunks to match what is drawn.
  const activeHunks = !ignoreWhitespace && hunks && hunks.length > 0 ? hunks : null;
  const hunksBlocked = ignoreWhitespace && Boolean(hunks && hunks.length > 0);
  const hunksKey = activeHunks ? hunkBarsKey(activeHunks) : "";
  const activeHunksRef = useRef(activeHunks);
  activeHunksRef.current = activeHunks;
  const onHunkActionRef = useRef(onHunkAction);
  useEffect(() => {
    onHunkActionRef.current = onHunkAction;
  }, [onHunkAction]);
  const hostRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const instanceRef = useRef<DiffInstance | null>(null);
  const chunksRef = useRef<readonly Chunk[]>([]);
  const navIndexRef = useRef(-1);
  const viewModuleRef = useRef<typeof import("@codemirror/view") | null>(null);
  const ratioRef = useRef(0.5);

  const showLineNumbers = useAppStore((state) => state.settings.lineNumbers);
  const wordWrapSetting = useAppStore((state) => state.settings.wordWrap);
  const wordWrap = wrap ?? Boolean(wordWrapSetting);
  const codeFontSize = useAppStore((state) => state.settings.codeFontSize);
  const codeFontFamily = useAppStore((state) => state.settings.codeFontFamily);
  const themeMode = useAppStore((state) => state.settings.theme);
  const systemDark =
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : true;
  const dark = themeMode === "ink" || themeMode === "slate" || (themeMode === "system" && systemDark);

  // Keep the latest callback in a ref so rebuilding the editor never depends on
  // a parent identity and reports stay stable across renders.
  const onNavChangeRef = useRef(onNavChange);
  useEffect(() => {
    onNavChangeRef.current = onNavChange;
  }, [onNavChange]);

  const emitNav = useCallback(() => {
    onNavChangeRef.current?.({ index: navIndexRef.current, count: chunksRef.current.length });
  }, []);

  // The change the cursor is on, per file. A rebuild of the same file
  // (content refresh, mode or wrap switch) keeps it; a new file starts on its
  // first change with autoFocusFirstChunk, else before any (0/N).
  const cursorRef = useRef<{ path: string; index: number } | null>(null);
  const autoFocusRef = useRef(autoFocusFirstChunk);
  autoFocusRef.current = autoFocusFirstChunk;

  const syncChunks = useCallback(
    (chunks: readonly Chunk[], index = -1) => {
      chunksRef.current = chunks;
      navIndexRef.current = index;
      emitNav();
    },
    [emitNav],
  );

  const applyRatio = useCallback((ratio: number) => {
    ratioRef.current = ratio;
    surfaceRef.current?.style.setProperty("--diff-split-ratio", String(ratio));
  }, []);

  const resetSplit = useCallback(() => {
    applyRatio(0.5);
    writeSplitRatio(0.5);
  }, [applyRatio]);

  // select: false (opening on a change) only scrolls, so the cursor, and
  // with it the Cmd+F seed word, stays where it was.
  const scrollToChunk = useCallback((index: number, select = true) => {
    const chunk = chunksRef.current[index];
    const instance = instanceRef.current;
    const viewModule = viewModuleRef.current;
    if (!chunk || !instance || !viewModule) return;
    const view = instance.mode === "split" ? instance.view.b : instance.view;
    const pos = Math.min(Math.max(chunk.fromB, 0), view.state.doc.length);
    if (select) view.dispatch({ selection: { anchor: pos } });
    view.dispatch({
      effects: viewModule.EditorView.scrollIntoView(pos, { y: "center", yMargin: 72 }),
    });
    if (instance.mode === "split") {
      // Both split editors share the merge view's outer scroller; centre the
      // change there as well so split mode lands on the same line as unified.
      window.requestAnimationFrame(() => {
        const outer = instance.view.dom;
        const block = view.lineBlockAt(pos);
        const outerRect = outer.getBoundingClientRect();
        const viewRect = view.dom.getBoundingClientRect();
        const viewTopInScroll = viewRect.top - outerRect.top + outer.scrollTop;
        const target = viewTopInScroll + block.top - outer.clientHeight / 2 + block.height / 2;
        const max = Math.max(0, outer.scrollHeight - outer.clientHeight);
        outer.scrollTop = Math.min(max, Math.max(0, target));
      });
    }
  }, []);

  const navigate = useCallback(
    (delta: number) => {
      const count = chunksRef.current.length;
      if (count === 0) return;
      const next = Math.min(count - 1, Math.max(0, navIndexRef.current + delta));
      if (next === navIndexRef.current) return;
      navIndexRef.current = next;
      cursorRef.current = { path, index: next };
      scrollToChunk(next);
      emitNav();
    },
    [emitNav, scrollToChunk, path],
  );

  /**
   * Put the change cursor back after a build: the kept change after a
   * rebuild of the same file, the first change of a new file with
   * autoFocusFirstChunk, otherwise none (0/N). The counter and the scroll
   * position always agree. Surfaces without a counter (story cards) never
   * scroll themselves: that would move the list.
   */
  const locate = useCallback(
    (chunks: readonly Chunk[]) => {
      const kept =
        cursorRef.current?.path === path ? cursorRef.current.index : autoFocusRef.current ? 0 : -1;
      if (!onNavChangeRef.current || chunks.length === 0 || kept < 0) {
        syncChunks(chunks);
        return;
      }
      const index = Math.min(kept, chunks.length - 1);
      cursorRef.current = { path, index };
      syncChunks(chunks, index);
      scrollToChunk(index, false);
    },
    [path, scrollToChunk, syncChunks],
  );

  const triggerFind = useCallback(() => {
    const instance = instanceRef.current;
    if (!instance) return;
    if (instance.mode === "unified") {
      openEditorFind(instance.view, false);
      return;
    }
    const active = document.activeElement;
    const target = active && instance.view.a.dom.contains(active) ? instance.view.a : instance.view.b;
    openEditorFind(target, false);
  }, []);

  useViewerFindTrigger(surfaceRef, triggerFind, status === "ready");

  useImperativeHandle(
    ref,
    () => ({
      nextChange: () => navigate(1),
      prevChange: () => navigate(-1),
      resetSplit,
      openFind: triggerFind,
      currentLine: () => {
        const instance = instanceRef.current;
        const chunk = chunksRef.current[Math.max(0, navIndexRef.current)];
        if (!instance || !chunk) return null;
        const doc = instance.mode === "split" ? instance.view.b.state.doc : instance.view.state.doc;
        return doc.lineAt(Math.min(chunk.fromB, doc.length)).number;
      },
    }),
    [navigate, resetSplit],
  );

  // Alt+Arrow navigates changes in both modes. Capturing at the window keeps
  // CodeMirror's own Alt+Arrow line commands (and undo history) untouched.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (event.defaultPrevented) return;
      if (document.querySelector(".lm-menu, .lm-modal")) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      // With two diff panes open, only the focused pane's surface navigates;
      // every mounted surface listens on window.
      const pane = surfaceRef.current?.closest(".app-viewer__pane");
      if (!surfaceRef.current?.isConnected || (pane && !pane.classList.contains("is-focused"))) return;
      event.preventDefault();
      event.stopPropagation();
      navigate(event.key === "ArrowDown" ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [navigate]);

  // Restore (and re-apply) the persisted split ratio.
  useEffect(() => {
    applyRatio(readSplitRatio());
  }, [mode, applyRatio]);

  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      document.body.classList.remove("is-resizing-git-split");
    };
  }, []);

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (mode !== "split" || event.button !== 0) return;
      const host = surfaceRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0) return;
      event.preventDefault();
      setDragging(true);
      document.body.classList.add("is-resizing-git-split");

      // With the hunk gap between the editors the ratio covers the width left
      // after it (diff-surface.css), so the divider follows the pointer.
      const gapWidth = host.querySelector<HTMLElement>(".diff-hunk-gap")?.getBoundingClientRect().width ?? 0;
      const usable = Math.max(1, rect.width - gapWidth);
      const onMove = (moveEvent: PointerEvent) => {
        applyRatio(clampRatio((moveEvent.clientX - rect.left) / usable));
      };
      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        dragCleanupRef.current = null;
        document.body.classList.remove("is-resizing-git-split");
        setDragging(false);
        writeSplitRatio(ratioRef.current);
      };
      dragCleanupRef.current = finish;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [mode, applyRatio],
  );

  const onHandleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      resetSplit();
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = clampRatio(ratioRef.current + (event.key === "ArrowLeft" ? -0.02 : 0.02));
    applyRatio(next);
    writeSplitRatio(next);
  };

  useEffect(() => {
    let cancelled = false;
    let disposable: Disposable | null = null;
    instanceRef.current = null;
    syncChunks([]);
    setStatus("loading");
    setError(null);

    const build = async () => {
      const [
        merge,
        stateMod,
        viewMod,
        languageMod,
        lezerMod,
        languageData,
      ] = await Promise.all([
        import("@codemirror/merge"),
        import("@codemirror/state"),
        import("@codemirror/view"),
        import("@codemirror/language"),
        import("@lezer/highlight"),
        import("@codemirror/language-data"),
      ]);
      if (cancelled) return;
      viewModuleRef.current = viewMod;

      const { MergeView, unifiedMergeView, getChunks, Change, diff: plainDiff } = merge;
      const diffConfig = ignoreWhitespace
        ? {
            override: (a: string, b: string) =>
              whitespaceInsensitiveDiff(
                a,
                b,
                (x: string, y: string) => plainDiff(x, y),
                (fromA, toA, fromB, toB) => new Change(fromA, toA, fromB, toB),
              ),
          }
        : undefined;
      const { EditorState } = stateMod;
      const { EditorView, lineNumbers, highlightSpecialChars, drawSelection } = viewMod;
      const { HighlightStyle, LanguageDescription, syntaxHighlighting } = languageMod;
      const { tags } = lezerMod;

      const fileName = path.slice(path.lastIndexOf("/") + 1);
      let languageExtensions: Extension[] = [];
      try {
        const description =
          LanguageDescription.matchFilename(languageData.languages, fileName) ??
          LanguageDescription.matchFilename(languageData.languages, path);
        if (description) {
          const support = await description.load();
          if (!cancelled) languageExtensions = [support];
        }
      } catch {
        languageExtensions = [];
      }
      if (cancelled) return;

      const highlightStyle = HighlightStyle.define([
        { tag: tags.keyword, color: "var(--syn-keyword)" },
        { tag: [tags.string, tags.special(tags.string)], color: "var(--syn-string)" },
        { tag: [tags.number, tags.bool, tags.null], color: "var(--syn-number)" },
        {
          tag: [tags.comment, tags.lineComment, tags.blockComment],
          color: "var(--syn-comment)",
          fontStyle: "italic",
        },
        {
          tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
          color: "var(--syn-function)",
        },
        { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--syn-type)" },
        { tag: tags.tagName, color: "var(--syn-tag)" },
        { tag: tags.attributeName, color: "var(--syn-attribute)" },
        { tag: tags.operator, color: "var(--syn-operator)" },
        { tag: [tags.punctuation, tags.bracket], color: "var(--syn-punctuation)" },
        { tag: tags.variableName, color: "var(--syn-variable)" },
        { tag: tags.constant(tags.variableName), color: "var(--syn-constant)" },
        { tag: tags.heading, color: "var(--syn-heading)", fontWeight: "600" },
        { tag: [tags.link, tags.url], color: "var(--accent)" },
        { tag: tags.invalid, color: "var(--syn-invalid)" },
      ]);

      const editorTheme = EditorView.theme(
        {
          "&": {
            backgroundColor: "var(--code-bg)",
            color: "var(--text)",
          },
          "&.cm-focused": { outline: "none" },
          ".cm-scroller": {
            fontFamily: "var(--git-code-font, var(--font-mono))",
            fontSize: "var(--git-code-size, var(--fs-code))",
            lineHeight: "var(--git-code-line, calc(var(--fs-code) + 7px))",
          },
          ".cm-content": {
            padding: "10px 0 18px",
            caretColor: "var(--accent)",
          },
          ".cm-line": { padding: "0 14px 0 6px" },
          ".cm-gutters": {
            backgroundColor: "var(--code-gutter)",
            color: "var(--text-3)",
            border: "none",
            borderRight: "1px solid var(--border)",
            fontFamily: "var(--git-code-font, var(--font-mono))",
            fontSize: "var(--git-code-size, var(--fs-code))",
          },
          // What the code viewer actually renders: CodeMirror's 5px/3px number
          // padding inside a 46px column.
          ".cm-lineNumbers .cm-gutterElement": {
            minWidth: "46px",
          },
          ".cm-activeLine": { backgroundColor: "transparent" },
          ".cm-activeLineGutter": { backgroundColor: "transparent" },
          ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
            backgroundColor: "var(--selection)",
          },
          ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
          ".cm-deletedChunk": {
            backgroundColor: "var(--diff-del-bg)",
            borderTop: "1px solid var(--border)",
            borderBottom: "1px solid var(--border)",
          },
          ".cm-changedLine": { backgroundColor: "var(--diff-add-bg)" },
          ".cm-changedText": { background: "var(--diff-add-word)" },
          ".cm-deletedText": { background: "var(--diff-del-word)" },
          ".cm-changedLineGutter, .cm-deletedLineGutter": {
            backgroundColor: "transparent",
            color: "var(--text-3)",
          },
        },
        { dark },
      );

      const hunkLabels = {
        stage: t("git.hunk.stage"),
        unstage: t("git.hunk.unstage"),
        discard: t("git.hunk.discard"),
        unstaged: t("git.hunk.unstagedLabel"),
        staged: t("git.hunk.stagedLabel"),
        lines: (from: number, to: number) => t("git.hunk.lines", { from, to }),
      };
      const onHunk = (hunk: GitHunk, op: GitHunkOp) => onHunkActionRef.current?.(hunk, op);
      // Unified view: a slim bar above each hunk. Split view uses the middle
      // gap instead (mountHunkGap below), so the code is not pushed apart.
      const hunkBars: Extension =
        activeHunksRef.current && mode !== "split"
          ? buildHunkBars(viewMod, stateMod, activeHunksRef.current, { labels: hunkLabels, onAction: onHunk })
          : [];
      let gapSchedule: (() => void) | null = null;
      const gapListener = EditorView.updateListener.of((update) => {
        if (update.geometryChanged || update.heightChanged || update.viewportChanged) gapSchedule?.();
      });

      const createSideExtensions = (): Extension[] => [
        editorTheme,
        searchHabits({ t: (key, params) => t(key, params), useSelectionFind: true }),
        syntaxHighlighting(highlightStyle),
        ...languageExtensions,
        highlightSpecialChars(),
        drawSelection(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0" }),
        wordWrap ? EditorView.lineWrapping : [],
        showLineNumbers ? lineNumbers() : [],
      ];

      const host = hostRef.current;
      if (!host) return;
      host.replaceChildren();

      const originalText = normalize(original);
      const modifiedText = normalize(modified);

      if (mode === "split") {
        const view = new MergeView({
          a: { doc: originalText, extensions: createSideExtensions() },
          b: { doc: modifiedText, extensions: [...createSideExtensions(), gapListener] },
          parent: host,
          orientation: "a-b",
          highlightChanges: true,
          gutter: true,
          revertControls: undefined,
          diffConfig,
        });
        const gap = activeHunksRef.current
          ? mountHunkGap(view, activeHunksRef.current, { labels: hunkLabels, onAction: onHunk })
          : null;
        gapSchedule = gap?.schedule ?? null;
        disposable = {
          destroy: () => {
            gap?.destroy();
            view.destroy();
          },
        };
        instanceRef.current = { mode: "split", view };
        locate(view.chunks);
      } else {
        const state = EditorState.create({
          doc: modifiedText,
          extensions: [
            ...createSideExtensions(),
            hunkBars,
            unifiedMergeView({
              original: originalText,
              highlightChanges: true,
              gutter: true,
              mergeControls: false,
              syntaxHighlightDeletions: false,
              allowInlineDiffs: false,
              diffConfig,
            }),
          ],
        });
        const view = new EditorView({ state, parent: host });
        disposable = { destroy: () => view.destroy() };
        instanceRef.current = { mode: "unified", view };
        locate(getChunks(view.state)?.chunks ?? []);
      }
      if (!cancelled) setStatus("ready");
    };

    build().catch((reason: unknown) => {
      if (cancelled) return;
      instanceRef.current = null;
      syncChunks([]);
      setError(reason instanceof Error ? reason.message : String(reason));
      setStatus("error");
    });

    return () => {
      cancelled = true;
      disposable?.destroy();
      instanceRef.current = null;
    };
    // hunksKey stands in for the hunk list (same ids, same bars); t re-labels them.
  }, [original, modified, path, mode, showLineNumbers, wordWrap, dark, syncChunks, locate, ignoreWhitespace, hunksKey, t]);

  // Busy state toggles the bar buttons in place, without rebuilding the editor.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // One hunk action at a time: every bar waits while one runs.
    for (const button of host.querySelectorAll<HTMLButtonElement>(".diff-hunk-bar__btn")) {
      button.disabled = Boolean(hunkBusyId);
    }
    for (const bar of host.querySelectorAll<HTMLElement>(".diff-hunk-bar")) {
      const ids = bar.dataset.hunkIds?.split(" ") ?? [];
      bar.toggleAttribute("data-busy", Boolean(hunkBusyId) && ids.includes(hunkBusyId ?? ""));
    }
  }, [hunkBusyId, hunksKey, status]);

  // The code viewer uses the setting as is; the diff matches it exactly.
  const size = clampCodeSize(codeFontSize);
  const family = CODE_FONT_STACKS[codeFontFamily] ?? CODE_FONT_STACKS.jetbrains;
  const showSides = mode === "split" && Boolean(sideLabels);

  return (
    <div
      ref={surfaceRef}
      className={
        "diff-surface" +
        (mode === "unified" ? " is-unified" : " is-split") +
        (dragging ? " is-resizing" : "") +
        (showSides ? " has-sides" : "") +
        (className ? " " + className : "")
      }
      style={SURFACE_STYLE(size, family)}
      data-mode={mode}
    >
      {hunksBlocked ? (
        <div className="diff-surface__notice" role="note" data-hunk-notice="whitespace">
          <LineIcon icon={Space} size={12} />
          <span>{t("git.hunk.offWhitespace")}</span>
        </div>
      ) : null}
      {showSides && sideLabels ? (
        <div className="diff-surface__sides" data-diff-sides>
          <span className="diff-surface__side" data-side="original" title={sideLabels.originalTitle ?? sideLabels.original}>
            {sideLabels.original}
          </span>
          <span className="diff-surface__side" data-side="modified" title={sideLabels.modifiedTitle ?? sideLabels.modified}>
            {sideLabels.modified}
          </span>
        </div>
      ) : null}
      <div ref={hostRef} className="diff-surface__host" aria-label={t("git.tabTitle")} />
      {mode === "split" ? (
        <button
          type="button"
          className="diff-split-handle"
          aria-label={t("git.resetSplit")}
          title={t("git.resetSplit")}
          data-diff-split-handle
          disabled={status !== "ready"}
          onPointerDown={startResize}
          onDoubleClick={(event) => {
            event.preventDefault();
            resetSplit();
          }}
          onKeyDown={onHandleKeyDown}
        />
      ) : null}
      {status === "loading" ? (
        <div className="diff-surface__state">
          <Spinner size={15} />
          <span>{t("common.loading")}</span>
        </div>
      ) : null}
      {status === "error" ? (
        <div className="diff-surface__state diff-surface__state--error">
          <LineIcon icon={CircleAlert} size={16} />
          <span>{error ?? t("git.diffLoadError")}</span>
        </div>
      ) : null}
    </div>
  );
});

/**
 * Toolbar toggle for the diffIgnoreWhitespace setting. Every DiffSurface that
 * does not pin ignoreWhitespace follows it.
 */
export function DiffWhitespaceToggle({ className }: { className?: string }) {
  const t = useT();
  const on = useAppStore((state) => Boolean(state.settings.diffIgnoreWhitespace));
  const updateSettings = useAppStore((state) => state.updateSettings);
  return (
    <button
      type="button"
      className={"diff-ws-toggle" + (on ? " is-on" : "") + (className ? " " + className : "")}
      aria-pressed={on}
      data-action="diff-ignore-whitespace"
      aria-label={t("git.diff.ignoreWhitespace")}
      title={t("git.diff.ignoreWhitespaceHint")}
      onClick={() => updateSettings({ diffIgnoreWhitespace: !on })}
    >
      <LineIcon icon={Space} size={12} />
      <span>{t("git.diff.ignoreWhitespace")}</span>
    </button>
  );
}
