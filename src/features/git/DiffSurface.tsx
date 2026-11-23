import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Extension } from "@codemirror/state";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { Spinner } from "@/ui/Spinner";
import { CircleAlert } from "lucide-react";
import { clampCodeSize, type DiffMode } from "./diffModel";

const CODE_FONT_STACKS: Record<string, string> = {
  jetbrains: '"JetBrains Mono Variable", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
  "system-mono": 'ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
  menlo: 'Menlo, "SF Mono", ui-monospace, Consolas, monospace',
};

interface DiffSurfaceProps {
  original: string;
  modified: string;
  path: string;
  mode: DiffMode;
  className?: string;
}

type Disposable = { destroy: () => void };

const SURFACE_STYLE = (size: number, family: string): CSSProperties =>
  ({
    "--git-code-size": size + "px",
    "--git-code-font": family,
  }) as CSSProperties;

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function DiffSurface({ original, modified, path, mode, className }: DiffSurfaceProps) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const showLineNumbers = useAppStore((state) => state.settings.lineNumbers);
  const wordWrap = useAppStore((state) => state.settings.wordWrap);
  const codeFontSize = useAppStore((state) => state.settings.codeFontSize);
  const codeFontFamily = useAppStore((state) => state.settings.codeFontFamily);
  const themeMode = useAppStore((state) => state.settings.theme);
  const systemDark =
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : true;
  const dark = themeMode === "ink" || themeMode === "slate" || (themeMode === "system" && systemDark);

  useEffect(() => {
    let cancelled = false;
    let disposable: Disposable | null = null;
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

      const { MergeView, unifiedMergeView } = merge;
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
            fontSize: "var(--git-code-size, 12.75px)",
            lineHeight: "1.55",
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
          },
          ".cm-lineNumbers .cm-gutterElement": {
            padding: "0 9px 0 12px",
            fontSize: "11.5px",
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

      const createSideExtensions = (): Extension[] => [
        editorTheme,
        syntaxHighlighting(highlightStyle),
        ...languageExtensions,
        highlightSpecialChars(),
        drawSelection(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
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
          b: { doc: modifiedText, extensions: createSideExtensions() },
          parent: host,
          orientation: "a-b",
          highlightChanges: true,
          gutter: true,
          revertControls: undefined,
        });
        disposable = { destroy: () => view.destroy() };
      } else {
        const state = EditorState.create({
          doc: modifiedText,
          extensions: [
            ...createSideExtensions(),
            unifiedMergeView({
              original: originalText,
              highlightChanges: true,
              gutter: true,
              mergeControls: false,
              syntaxHighlightDeletions: false,
              allowInlineDiffs: false,
            }),
          ],
        });
        const view = new EditorView({ state, parent: host });
        disposable = { destroy: () => view.destroy() };
      }
      if (!cancelled) setStatus("ready");
    };

    build().catch((reason: unknown) => {
      if (cancelled) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      setStatus("error");
    });

    return () => {
      cancelled = true;
      disposable?.destroy();
    };
  }, [original, modified, path, mode, showLineNumbers, wordWrap, dark]);

  const size = clampCodeSize(codeFontSize);
  const family = CODE_FONT_STACKS[codeFontFamily] ?? CODE_FONT_STACKS.jetbrains;

  return (
    <div
      className={"diff-surface" + (mode === "unified" ? " is-unified" : " is-split") + (className ? " " + className : "")}
      style={SURFACE_STYLE(size, family)}
      data-mode={mode}
    >
      <div ref={hostRef} className="diff-surface__host" aria-label={t("git.tabTitle")} />
      {status === "loading" ? (
        <div className="diff-surface__state">
          <Spinner size={15} />
          <span>{t("common.loading")}</span>
        </div>
      ) : null}
      {status === "error" ? (
        <div className="diff-surface__state diff-surface__state--error">
          <CircleAlert size={17} />
          <span>{error ?? t("git.diffLoadError")}</span>
        </div>
      ) : null}
    </div>
  );
}