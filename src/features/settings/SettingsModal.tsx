import {
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  BookOpen,
  Check,
  Code2,
  FolderSearch,
  Info,
  Minus,
  PenLine,
  Plus,
  RotateCcw,
  Search,
  SearchX,
  ShieldCheck,
  SunMoon,
  X,
  type LucideIcon,
} from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "@/store/appStore";
import { useT, type TKey } from "@/i18n";
import { useConfirm } from "@/ui/useConfirm";
import { Modal } from "@/ui/Modal";
import { Switch } from "@/ui/Switch";
import { Segmented } from "@/ui/Segmented";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { TextField } from "@/ui/TextField";
import { useReducedMotion } from "@/hooks/useMotion";
import { DARK_THEME_IDS, LIGHT_THEME_IDS, THEMES } from "@/lib/theme";
import type { CodeFontId, DarkThemeId, DocWidth, Language, LightThemeId, ThemeId, ThemePreference } from "@/types";
import { APP_VERSION } from "@/lib/defaults";
import { UI_ZOOM_DEFAULT, UI_ZOOM_LEVELS } from "@/lib/uiZoom";
import { normalizeUiTextSize, UI_TEXT_SIZES, type UiTextSize } from "@/lib/uiTextSize";
import { LineIcon } from "@/ui/icon";
import { TerminalGlyph } from "@/features/terminal/TerminalGlyph";
import { UpdateCheckRow } from "@/features/update/UpdateCheckRow";

const UI_TEXT_SIZE_LABELS: Record<UiTextSize, TKey> = {
  small: "settings.uiTextSize.small",
  standard: "settings.uiTextSize.standard",
  large: "settings.uiTextSize.large",
};

type SectionId = "appearance" | "code" | "reading" | "editing" | "terminal" | "files" | "privacy" | "about";

interface SearchRow {
  key: string;
  label: string;
  hint?: string;
  keywords?: string[];
  content: ReactNode;
}

interface SettingsSectionModel {
  id: SectionId;
  title: string;
  icon: LucideIcon;
  rows: SearchRow[];
}

const SECTION_IDS: SectionId[] = ["appearance", "code", "reading", "editing", "terminal", "files", "privacy", "about"];

/** Id of a row's hint; the row's control points at it with aria-describedby. */
const hintId = (key: string) => "settings-hint-" + key;

interface RowProps {
  label: string;
  hint?: string;
  /** Row key; names the hint element so the control can reference it. */
  hintKey?: string;
  children: ReactNode;
}

function Hint({ hint, hintKey }: { hint?: string; hintKey?: string }) {
  if (!hint) return null;
  return (
    <span className="settings-row__hint" id={hintKey ? hintId(hintKey) : undefined}>
      {hint}
    </span>
  );
}

function Row({ label, hint, hintKey, children }: RowProps) {
  return (
    <div className="settings-row">
      <div className="settings-row__text">
        <span className="settings-row__label">{label}</span>
        <Hint hint={hint} hintKey={hintKey} />
      </div>
      <div className="settings-row__control">{children}</div>
    </div>
  );
}

function Block({ label, hint, hintKey, children }: RowProps) {
  return (
    <div className="settings-block">
      <div className="settings-block__head">
        <span className="settings-row__label">{label}</span>
        <Hint hint={hint} hintKey={hintKey} />
      </div>
      {children}
    </div>
  );
}

function Stepper({
  value,
  min,
  max,
  step,
  onChange,
  suffix,
  label,
  describedBy,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  suffix?: string;
  label: string;
  describedBy?: string;
}) {
  const t = useT();
  return (
    <div className="settings-stepper" role="group" aria-label={label} aria-describedby={describedBy}>
      <button
        type="button"
        className="settings-stepper__btn"
        disabled={value <= min}
        onClick={() => onChange(Math.max(min, value - step))}
        aria-label={t("settings.decrease")}
      >
        <LineIcon icon={Minus} size={12} />
      </button>
      <span className="settings-stepper__value" aria-live="polite">
        {value}
        {suffix ? <span className="settings-stepper__suffix">{suffix}</span> : null}
      </span>
      <button
        type="button"
        className="settings-stepper__btn"
        disabled={value >= max}
        onClick={() => onChange(Math.min(max, value + step))}
        aria-label={t("settings.increase")}
      >
        <LineIcon icon={Plus} size={12} />
      </button>
    </div>
  );
}

// Memoized: the shell renders it permanently and would otherwise rebuild every
// section's controls on each of its renders, even while the dialog is closed.
export const SettingsModal = memo(function SettingsModal() {
  const t = useT();
  const confirm = useConfirm();
  const open = useAppStore((state) => state.settingsOpen);
  const setOpen = useAppStore((state) => state.setSettingsOpen);
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const resetSettings = useAppStore((state) => state.resetSettings);

  const [ignoreText, setIgnoreText] = useState(settings.ignorePatterns.join(", "));
  const ignoreRef = useRef<HTMLTextAreaElement>(null);
  const ignoreTimer = useRef<number | null>(null);

  const [query, setQuery] = useState("");
  const [active, setActive] = useState<SectionId>("appearance");
  const searchRef = useRef<HTMLInputElement>(null);
  // State, not a ref: the Modal mounts its body one render after `open` flips,
  // so effects keyed on `open` alone ran before the scroll container existed and
  // the scroll spy never attached.
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const navRefs = useRef<Map<SectionId, HTMLButtonElement>>(new Map());
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    if (document.activeElement === ignoreRef.current) return;
    setIgnoreText(settings.ignorePatterns.join(", "));
  }, [settings.ignorePatterns]);

  useEffect(() => {
    return () => {
      if (ignoreTimer.current !== null) window.clearTimeout(ignoreTimer.current);
    };
  }, []);

  const commitIgnore = (value: string) => {
    const patterns = value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    updateSettings({ ignorePatterns: patterns });
  };

  const materialPercent = Math.round(settings.materialOpacity * 100);
  const materialFill = ((materialPercent - 45) / 55) * 100;

  const tokens = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    const list = trimmed.split(/\s+/).filter(Boolean);
    return list;
  }, [query]);

  const matcher = (text: string) => {
    if (tokens.length === 0) return true;
    const haystack = text.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  };

  const themeKeywords = [
    t("settings.theme.system"),
    t("settings.theme.systemHint"),
    ...THEMES.flatMap((theme) => [t(theme.labelKey), t(theme.descKey)]),
    t("settings.theme.systemLight"),
    t("settings.theme.systemDark"),
    t("settings.theme.systemPairing"),
    "theme",
    "dark",
    "light",
    "dark mode",
    "appearance",
    "color",
    "主题",
    "浅色",
    "深色",
    "暗色",
    "亮色",
    "夜间",
    "外观",
    "配色",
  ];
  // The Follow system thumbnail shows the paired themes; an unknown id keeps
  // the stylesheet colour.
  const themeBackground = (id: ThemeId) => THEMES.find((item) => item.id === id)?.background;
  const themeLabel = (id: ThemeId) => {
    const theme = THEMES.find((item) => item.id === id);
    return theme ? t(theme.labelKey) : id;
  };

  const sections: SettingsSectionModel[] = [
    {
      id: "appearance",
      title: t("settings.nav.appearance"),
      icon: SunMoon,
      rows: [
        {
          key: "theme",
          label: t("settings.theme"),
          hint: t("settings.theme.systemHint"),
          keywords: themeKeywords,
          content: (
            <Block label={t("settings.theme")}>
              <div className="theme-grid" role="group" aria-label={t("settings.theme")}>
                <button
                  type="button"
                  className={clsx("theme-card", settings.theme === "system" && "is-active")}
                  data-theme="system"
                  aria-pressed={settings.theme === "system"}
                  onClick={() => updateSettings({ theme: "system" })}
                >
                  <span className="theme-card__preview theme-card__preview--system">
                    <span
                      className="theme-card__half theme-card__half--light"
                      data-preview-theme={settings.systemLightTheme}
                      style={{ background: themeBackground(settings.systemLightTheme) }}
                    />
                    <span
                      className="theme-card__half theme-card__half--dark"
                      data-preview-theme={settings.systemDarkTheme}
                      style={{ background: themeBackground(settings.systemDarkTheme) }}
                    />
                  </span>
                  <span className="theme-card__name">
                    {t("settings.theme.system")}
                    {settings.theme === "system" ? <LineIcon icon={Check} size={12} className="theme-card__check" /> : null}
                  </span>
                  <span className="theme-card__desc">{t("settings.theme.systemHint")}</span>
                </button>
                {THEMES.map((theme) => (
                  <button
                    key={theme.id}
                    type="button"
                    data-theme={theme.id}
                    className={clsx("theme-card", settings.theme === theme.id && "is-active")}
                    aria-pressed={settings.theme === theme.id}
                    onClick={() => updateSettings({ theme: theme.id as ThemePreference })}
                  >
                    <span className="theme-card__preview" style={{ background: theme.background }}>
                      <span className="theme-card__bar" style={{ background: theme.accent }} />
                      <span
                        className="theme-card__line"
                        style={{ background: theme.mode === "light" ? "rgba(20,18,15,.26)" : "rgba(255,255,255,.3)" }}
                      />
                      <span
                        className="theme-card__line theme-card__line--short"
                        style={{ background: theme.mode === "light" ? "rgba(20,18,15,.16)" : "rgba(255,255,255,.18)" }}
                      />
                      <span className="theme-card__dot" style={{ borderColor: theme.accent }} />
                    </span>
                    <span className="theme-card__name">
                      {t(theme.labelKey)}
                      {settings.theme === theme.id ? <LineIcon icon={Check} size={12} className="theme-card__check" /> : null}
                    </span>
                    <span className="theme-card__desc">{t(theme.descKey)}</span>
                  </button>
                ))}
              </div>
              {settings.theme === "system" ? (
                <div className="theme-pairing" role="group" aria-label={t("settings.theme.systemPairing")} data-theme-pairing>
                  <div className="theme-pairing__item" data-pairing="light">
                    <span className="theme-pairing__label">{t("settings.theme.systemLight")}</span>
                    <Segmented<LightThemeId>
                      size="sm"
                      aria-label={t("settings.theme.systemLight")}
                      value={settings.systemLightTheme}
                      onChange={(systemLightTheme) => updateSettings({ systemLightTheme })}
                      options={LIGHT_THEME_IDS.map((id) => ({ value: id, label: themeLabel(id) }))}
                    />
                  </div>
                  <div className="theme-pairing__item" data-pairing="dark">
                    <span className="theme-pairing__label">{t("settings.theme.systemDark")}</span>
                    <Segmented<DarkThemeId>
                      size="sm"
                      aria-label={t("settings.theme.systemDark")}
                      value={settings.systemDarkTheme}
                      onChange={(systemDarkTheme) => updateSettings({ systemDarkTheme })}
                      options={DARK_THEME_IDS.map((id) => ({ value: id, label: themeLabel(id) }))}
                    />
                  </div>
                </div>
              ) : null}
            </Block>
          ),
        },
        {
          key: "ui-text-size",
          label: t("settings.uiTextSize"),
          hint: t("settings.uiTextSize.desc"),
          keywords: ["text", "font", "size", "small", "large", "文字", "字号", "字体", "大小"],
          content: (
            <Row label={t("settings.uiTextSize")} hint={t("settings.uiTextSize.desc")} hintKey="ui-text-size">
              <div data-ui-text-size-control>
                <Segmented<UiTextSize>
                  aria-label={t("settings.uiTextSize")}
                  aria-describedby={hintId("ui-text-size")}
                  value={normalizeUiTextSize(settings.uiTextSize)}
                  onChange={(uiTextSize) => updateSettings({ uiTextSize })}
                  options={UI_TEXT_SIZES.map((size) => ({ value: size, label: t(UI_TEXT_SIZE_LABELS[size]) }))}
                />
              </div>
            </Row>
          ),
        },
        {
          key: "ui-zoom",
          label: t("settings.uiZoom"),
          hint: t("settings.uiZoom.desc"),
          keywords: ["zoom", "scale", "size", "缩放", "放大", "缩小", "比例"],
          content: (
            <Block label={t("settings.uiZoom")} hint={t("settings.uiZoom.desc")} hintKey="ui-zoom">
              <div className="settings-zoom" data-ui-zoom-control>
                <Segmented<string>
                  size="sm"
                  aria-label={t("settings.uiZoom")}
                  aria-describedby={hintId("ui-zoom")}
                  value={String(settings.uiZoom)}
                  onChange={(value) => updateSettings({ uiZoom: Number(value) })}
                  options={UI_ZOOM_LEVELS.map((level) => ({ value: String(level), label: level + "%" }))}
                />
                <IconButton
                  icon={RotateCcw}
                  size="sm"
                  label={t("settings.uiZoom.reset")}
                  disabled={settings.uiZoom === UI_ZOOM_DEFAULT}
                  onClick={() => updateSettings({ uiZoom: UI_ZOOM_DEFAULT })}
                />
              </div>
            </Block>
          ),
        },
        {
          key: "language",
          label: t("settings.language"),
          keywords: [t("settings.language.zh"), t("settings.language.en"), "language", "语言", "中文", "English"],
          content: (
            <Row label={t("settings.language")}>
              <Segmented<Language>
                aria-label={t("settings.language")}
                value={settings.language}
                onChange={(language) => updateSettings({ language })}
                options={[
                  { value: "zh", label: t("settings.language.zh") },
                  { value: "en", label: t("settings.language.en") },
                ]}
              />
            </Row>
          ),
        },
        {
          key: "tab-bar-wrap",
          label: t("settings.tabBarWrap"),
          hint: t("settings.tabBarWrap.desc"),
          keywords: ["tabs", "tab bar", "wrap", "多行", "换行", "标签", "标签页", "标签栏"],
          content: (
            <Row label={t("settings.tabBarWrap")} hint={t("settings.tabBarWrap.desc")} hintKey="tab-bar-wrap">
              <Switch
                checked={settings.tabBarMode === "wrap"}
                onChange={(wrap) => updateSettings({ tabBarMode: wrap ? "wrap" : "scroll" })}
                label={t("settings.tabBarWrap")}
                aria-describedby={hintId("tab-bar-wrap")}
              />
            </Row>
          ),
        },
        {
          key: "material",
          label: t("settings.material"),
          hint: t("settings.material.desc"),
          keywords: ["transparency", "opacity", "translucent", "material", "blur", "透明", "不透明", "半透明", "材质", "毛玻璃"],
          content: (
            <Block label={t("settings.material")} hint={t("settings.material.desc")} hintKey="material">
              <div className="settings-slider">
                <span className="settings-slider__track-wrap">
                  <input
                    type="range"
                    min={45}
                    max={100}
                    step={1}
                    value={materialPercent}
                    className="settings-slider__input"
                    style={{ "--settings-fill": materialFill + "%" } as CSSProperties}
                    aria-label={t("settings.material")}
                    aria-describedby={hintId("material")}
                    aria-valuetext={t("settings.material.value", { value: materialPercent })}
                    onChange={(event) => updateSettings({ materialOpacity: Number(event.target.value) / 100 })}
                  />
                </span>
                <span className="settings-slider__value">{t("settings.material.value", { value: materialPercent })}</span>
              </div>
            </Block>
          ),
        },
        {
          key: "reduce-motion",
          label: t("settings.reduceMotion"),
          keywords: ["motion", "animation", "animations", "reduce", "动效", "动画", "过渡"],
          content: (
            <Row label={t("settings.reduceMotion")}>
              <Switch
                checked={settings.reduceMotion}
                onChange={(reduceMotion) => updateSettings({ reduceMotion })}
                label={t("settings.reduceMotion")}
              />
            </Row>
          ),
        },
      ],
    },
    {
      id: "code",
      title: t("settings.nav.code"),
      icon: Code2,
      rows: [
        {
          key: "code-font-size",
          label: t("settings.codeFontSize"),
          keywords: ["code", "font", "size", "editor", "代码", "字号", "字体大小", "编辑器"],
          content: (
            <Row label={t("settings.codeFontSize")}>
              <Stepper
                label={t("settings.codeFontSize")}
                value={settings.codeFontSize}
                min={11}
                max={20}
                step={1}
                suffix="px"
                onChange={(codeFontSize) => updateSettings({ codeFontSize })}
              />
            </Row>
          ),
        },
        {
          key: "code-font-family",
          label: t("settings.codeFontFamily"),
          keywords: [
            t("settings.codeFont.jetbrains"),
            t("settings.codeFont.system-mono"),
            t("settings.codeFont.menlo"),
            "font",
            "monospace",
            "typeface",
            "字体",
            "等宽",
          ],
          content: (
            <Row label={t("settings.codeFontFamily")}>
              <Segmented<CodeFontId>
                aria-label={t("settings.codeFontFamily")}
                value={settings.codeFontFamily}
                onChange={(codeFontFamily) => updateSettings({ codeFontFamily })}
                options={[
                  { value: "jetbrains", label: t("settings.codeFont.jetbrains") },
                  { value: "system-mono", label: t("settings.codeFont.system-mono") },
                  { value: "menlo", label: t("settings.codeFont.menlo") },
                ]}
              />
            </Row>
          ),
        },
        {
          key: "word-wrap",
          label: t("settings.wordWrap"),
          keywords: ["wrap", "word wrap", "soft wrap", "long lines", "换行", "折行", "自动换行"],
          content: (
            <Row label={t("settings.wordWrap")}>
              <Switch
                checked={settings.wordWrap}
                onChange={(wordWrap) => updateSettings({ wordWrap })}
                label={t("settings.wordWrap")}
              />
            </Row>
          ),
        },
        {
          key: "line-numbers",
          label: t("settings.lineNumbers"),
          keywords: ["line numbers", "gutter", "行号"],
          content: (
            <Row label={t("settings.lineNumbers")}>
              <Switch
                checked={settings.lineNumbers}
                onChange={(lineNumbers) => updateSettings({ lineNumbers })}
                label={t("settings.lineNumbers")}
              />
            </Row>
          ),
        },
      ],
    },
    {
      id: "reading",
      title: t("settings.nav.reading"),
      icon: BookOpen,
      rows: [
        {
          key: "doc-font-size",
          label: t("settings.docFontSize"),
          keywords: ["document", "markdown", "font", "size", "文档", "字号", "字体大小"],
          content: (
            <Row label={t("settings.docFontSize")}>
              <Stepper
                label={t("settings.docFontSize")}
                value={settings.docFontSize}
                min={13}
                max={22}
                step={1}
                suffix="px"
                onChange={(docFontSize) => updateSettings({ docFontSize })}
              />
            </Row>
          ),
        },
        {
          key: "doc-width",
          label: t("settings.docWidth"),
          keywords: ["width", "narrow", "wide", "full width", "宽度", "窄", "宽", "通栏"],
          content: (
            <Row label={t("settings.docWidth")}>
              <Segmented<DocWidth>
                aria-label={t("settings.docWidth")}
                value={settings.docWidth}
                onChange={(docWidth) => updateSettings({ docWidth })}
                options={[
                  { value: "narrow", label: t("settings.docWidth.narrow") },
                  { value: "wide", label: t("settings.docWidth.wide") },
                  { value: "full", label: t("markdown.width.full") },
                ]}
              />
            </Row>
          ),
        },
        {
          key: "doc-table-wrap",
          label: t("settings.docTableWrap"),
          hint: t("settings.docTableWrap.desc"),
          keywords: ["wrap", "table", "code block", "scroll", "换行", "表格", "代码块", "横向滚动"],
          content: (
            <Row label={t("settings.docTableWrap")} hint={t("settings.docTableWrap.desc")} hintKey="doc-table-wrap">
              <Switch
                checked={settings.docTableWrap}
                onChange={(docTableWrap) => updateSettings({ docTableWrap })}
                label={t("settings.docTableWrap")}
                aria-describedby={hintId("doc-table-wrap")}
              />
            </Row>
          ),
        },
        {
          key: "outline",
          label: t("settings.outline"),
          keywords: ["outline", "toc", "table of contents", "headings", "大纲", "目录", "标题"],
          content: (
            <Row label={t("settings.outline")}>
              <Switch
                checked={settings.showOutline}
                onChange={(showOutline) => updateSettings({ showOutline })}
                label={t("settings.outline")}
              />
            </Row>
          ),
        },
      ],
    },
    {
      id: "editing",
      title: t("settings.nav.editing"),
      icon: PenLine,
      rows: [
        {
          key: "editable-text",
          label: t("edit.editableText"),
          hint: t("edit.editableTextDesc"),
          keywords: ["edit", "editing", "editor", "write", "save", "read-only", "readonly", t("edit.save"), "编辑", "只读", "保存", "修改"],
          content: (
            <Row label={t("edit.editableText")} hint={t("edit.editableTextDesc")} hintKey="editable-text">
              <Switch
                checked={settings.editableText}
                onChange={(editableText) => updateSettings({ editableText })}
                label={t("edit.editableText")}
                aria-describedby={hintId("editable-text")}
              />
            </Row>
          ),
        },
        {
          key: "markdown-default-mode",
          label: t("settings.markdownDefaultMode"),
          hint: t("settings.markdownDefaultMode.desc"),
          keywords: ["markdown", "md", "preview", "split", "edit", "source", "view", "mode", "预览", "分栏", "编辑", "源码", "视图", "模式"],
          content: (
            <Row
              label={t("settings.markdownDefaultMode")}
              hint={t("settings.markdownDefaultMode.desc")}
              hintKey="markdown-default-mode"
            >
              <Segmented<"preview" | "split" | "edit">
                aria-label={t("settings.markdownDefaultMode")}
                aria-describedby={hintId("markdown-default-mode")}
                value={settings.markdownDefaultMode}
                onChange={(markdownDefaultMode) => updateSettings({ markdownDefaultMode })}
                options={[
                  { value: "preview", label: t("settings.markdownDefaultMode.preview") },
                  { value: "split", label: t("settings.markdownDefaultMode.split") },
                  { value: "edit", label: t("settings.markdownDefaultMode.edit") },
                ]}
              />
            </Row>
          ),
        },
        {
          key: "markdown-edit-style",
          label: t("settings.markdownEditStyle"),
          hint: t("settings.markdownEditStyle.desc"),
          keywords: ["markdown", "md", "live", "preview", "plain", "source", "wysiwyg", "obsidian", "源码", "所见即所得", "标记"],
          content: (
            <Row
              label={t("settings.markdownEditStyle")}
              hint={t("settings.markdownEditStyle.desc")}
              hintKey="markdown-edit-style"
            >
              <Segmented<"live" | "plain">
                aria-label={t("settings.markdownEditStyle")}
                aria-describedby={hintId("markdown-edit-style")}
                value={settings.markdownEditStyle}
                onChange={(markdownEditStyle) => updateSettings({ markdownEditStyle })}
                options={[
                  { value: "live", label: t("settings.markdownEditStyle.live") },
                  { value: "plain", label: t("settings.markdownEditStyle.plain") },
                ]}
              />
            </Row>
          ),
        },
      ],
    },
    {
      id: "terminal",
      title: t("settings.nav.terminal"),
      icon: TerminalGlyph,
      rows: [
        {
          key: "terminal-font-size",
          label: t("settings.terminalFontSize"),
          hint: t("settings.terminalFontSize.desc"),
          keywords: ["terminal", "shell", "font", "size", "终端", "字号", "字体"],
          content: (
            <Row label={t("settings.terminalFontSize")} hint={t("settings.terminalFontSize.desc")} hintKey="terminal-font-size">
              <Stepper
                label={t("settings.terminalFontSize")}
                describedBy={hintId("terminal-font-size")}
                value={settings.terminalFontSize}
                min={11}
                max={20}
                step={1}
                suffix="px"
                onChange={(terminalFontSize) => updateSettings({ terminalFontSize })}
              />
            </Row>
          ),
        },
        {
          key: "terminal-height",
          label: t("settings.terminalHeight"),
          hint: t("settings.terminalHeight.desc"),
          keywords: ["terminal", "height", "panel", "resize", t("terminal.hide"), "终端", "高度", "面板"],
          content: (
            <Row label={t("settings.terminalHeight")} hint={t("settings.terminalHeight.desc")} hintKey="terminal-height">
              <Stepper
                label={t("settings.terminalHeight")}
                describedBy={hintId("terminal-height")}
                value={settings.terminalHeight}
                min={180}
                max={480}
                step={20}
                suffix="px"
                onChange={(terminalHeight) => updateSettings({ terminalHeight })}
              />
            </Row>
          ),
        },
      ],
    },
    {
      id: "files",
      title: t("settings.nav.files"),
      icon: FolderSearch,
      rows: [
        {
          key: "auto-refresh",
          label: t("settings.autoRefresh"),
          hint: t("settings.autoRefresh.desc"),
          keywords: [t("watch.updated"), "watch", "refresh", "reload", "external", "disk", "监听", "刷新", "重新加载", "外部"],
          content: (
            <Row label={t("settings.autoRefresh")} hint={t("settings.autoRefresh.desc")} hintKey="auto-refresh">
              <Switch
                checked={settings.autoRefresh}
                onChange={(autoRefresh) => updateSettings({ autoRefresh })}
                label={t("settings.autoRefresh")}
                aria-describedby={hintId("auto-refresh")}
              />
            </Row>
          ),
        },
        {
          key: "show-ignored",
          label: t("settings.showIgnored"),
          keywords: [t("settings.ignored"), "ignored", "hidden", "show", "gitignore", "忽略", "隐藏", "显示"],
          content: (
            <Row label={t("settings.showIgnored")}>
              <Switch
                checked={settings.showIgnored}
                onChange={(showIgnored) => updateSettings({ showIgnored })}
                label={t("settings.showIgnored")}
              />
            </Row>
          ),
        },
        {
          key: "explorer-auto-reveal",
          label: t("settings.explorerAutoReveal"),
          hint: t("settings.explorerAutoReveal.desc"),
          keywords: ["reveal", "follow", "active file", "explorer", "tree", "autoReveal", "定位", "跟随", "文件树", "当前文件"],
          content: (
            <Row
              label={t("settings.explorerAutoReveal")}
              hint={t("settings.explorerAutoReveal.desc")}
              hintKey="explorer-auto-reveal"
            >
              <Switch
                checked={settings.explorerAutoReveal}
                onChange={(explorerAutoReveal) => updateSettings({ explorerAutoReveal })}
                label={t("settings.explorerAutoReveal")}
                aria-describedby={hintId("explorer-auto-reveal")}
              />
            </Row>
          ),
        },
        {
          key: "ignored",
          label: t("settings.ignored"),
          hint: t("settings.ignored.desc"),
          keywords: [t("settings.showIgnored"), "ignore", "exclude", "hidden", "gitignore", "node_modules", "忽略", "排除", "隐藏"],
          content: (
            <Block label={t("settings.ignored")} hint={t("settings.ignored.desc")} hintKey="ignored">
              <textarea
                id="ignore-patterns"
                ref={ignoreRef}
                className="settings-textarea"
                value={ignoreText}
                rows={3}
                spellCheck={false}
                placeholder={t("settings.ignored.placeholder")}
                aria-label={t("settings.ignored")}
                aria-describedby={hintId("ignored")}
                onChange={(event) => {
                  const value = event.target.value;
                  setIgnoreText(value);
                  if (ignoreTimer.current !== null) window.clearTimeout(ignoreTimer.current);
                  ignoreTimer.current = window.setTimeout(() => {
                    ignoreTimer.current = null;
                    commitIgnore(value);
                  }, 500);
                }}
                onBlur={(event) => {
                  if (ignoreTimer.current !== null) {
                    window.clearTimeout(ignoreTimer.current);
                    ignoreTimer.current = null;
                  }
                  commitIgnore(event.target.value);
                }}
              />
            </Block>
          ),
        },
      ],
    },
    {
      id: "privacy",
      title: t("settings.nav.privacy"),
      icon: ShieldCheck,
      rows: [
        {
          key: "auto-update",
          label: t("settings.autoUpdate"),
          hint: t("settings.autoUpdate.desc"),
          keywords: [t("settings.checkUpdates"), "update", "updates", "upgrade", "version", "github", "network", "privacy", "更新", "升级", "版本", "网络", "隐私"],
          content: (
            <Row label={t("settings.autoUpdate")} hint={t("settings.autoUpdate.desc")} hintKey="auto-update">
              <Switch
                checked={settings.autoCheckUpdates}
                onChange={(autoCheckUpdates) => updateSettings({ autoCheckUpdates })}
                label={t("settings.autoUpdate")}
                aria-describedby={hintId("auto-update")}
              />
            </Row>
          ),
        },
        {
          key: "check-updates",
          label: t("settings.checkUpdates"),
          keywords: ["update", "check", "version", APP_VERSION, "更新", "检查", "版本"],
          content: <UpdateCheckRow label={t("settings.checkUpdates")} />,
        },
      ],
    },
    {
      id: "about",
      title: t("settings.nav.about"),
      icon: Info,
      rows: [
        {
          key: "about",
          label: t("settings.about"),
          keywords: [APP_VERSION, t("settings.version"), t("settings.reset"), t("settings.resetDesc"), "Lume", "version", "about", "reset", "defaults", "版本", "关于", "重置", "恢复默认"],
          content: (
            <div className="settings-about">
              <div className="settings-about__brand">
                <span className="settings-about__mark" aria-hidden="true">
                  L
                </span>
                <div>
                  <div className="settings-about__name">Lume</div>
                  <div className="settings-about__meta">
                    {t("settings.version")} {APP_VERSION}
                  </div>
                  <p className="settings-about__tagline">{t("app.tagline")}</p>
                </div>
              </div>
              <div className="settings-about__footer">
                <p className="settings-row__hint" id={hintId("reset")}>
                  {t("settings.resetDesc")}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-describedby={hintId("reset")}
                  onClick={() => {
                    void (async () => {
                      if (await confirm(t("settings.resetConfirm"))) resetSettings();
                    })();
                  }}
                >
                  <LineIcon icon={RotateCcw} size={14} />
                  {t("settings.reset")}
                </Button>
              </div>
            </div>
          ),
        },
      ],
    },
  ];

  const rowMatches = (row: SearchRow) => matcher([row.label, row.hint ?? "", ...(row.keywords ?? [])].join(" "));

  const matchingSections = sections.filter((section) => matcher(section.title) || section.rows.some(rowMatches));
  const visibleIds = matchingSections.map((section) => section.id).join(",");
  const hasQuery = tokens.length > 0;

  // Clicking a section wins over the scroll spy until the user scrolls again:
  // short sections at the bottom (privacy → about) would otherwise steal it.
  const pinnedRef = useRef<SectionId | null>(null);
  const goToSection = (id: SectionId) => {
    pinnedRef.current = id;
    setActive(id);
    const container = scrollNode;
    const node = container?.querySelector<HTMLElement>('[data-settings-section="' + id + '"]');
    if (container && node) {
      const top = node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 10;
      container.scrollTo({ top: Math.max(0, top), behavior: reducedMotion ? "auto" : "smooth" });
    }
    navRefs.current.get(id)?.focus();
  };

  const onNavKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, id: SectionId) => {
    const ids = matchingSections.map((section) => section.id);
    const index = ids.indexOf(id);
    if (index < 0) return;
    let next = -1;
    if (event.key === "ArrowDown") next = (index + 1) % ids.length;
    else if (event.key === "ArrowUp") next = (index - 1 + ids.length) % ids.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = ids.length - 1;
    if (next < 0) return;
    event.preventDefault();
    goToSection(ids[next]);
  };

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive("appearance");
    const timer = window.setTimeout(() => searchRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (!matchingSections.some((section) => section.id === active)) {
      setActive(matchingSections[0]?.id ?? "appearance");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, visibleIds]);

  useEffect(() => {
    if (!open) return;
    scrollNode?.scrollTo({ top: 0 });
  }, [open, query, scrollNode]);

  useEffect(() => {
    if (!open) return;
    const container = scrollNode;
    if (!container) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const containerTop = container.getBoundingClientRect().top;
      const nodes = Array.from(container.querySelectorAll<HTMLElement>("[data-settings-section]"));
      if (nodes.length === 0) return;
      const atTop = container.scrollTop <= 2;
      const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 2;
      let next = nodes[0].dataset.settingsSection as SectionId;
      if (atTop) {
        next = nodes[0].dataset.settingsSection as SectionId;
      } else if (atBottom) {
        next = nodes[nodes.length - 1].dataset.settingsSection as SectionId;
      } else {
        for (const node of nodes) {
          if (node.getBoundingClientRect().top - containerTop <= 64) {
            next = node.dataset.settingsSection as SectionId;
          } else {
            break;
          }
        }
      }
      if (pinnedRef.current !== null) return;
      setActive((previous) => (previous === next ? previous : next));
    };
    const onScroll = () => {
      if (frame === 0) frame = window.requestAnimationFrame(update);
    };
    const releasePin = () => {
      pinnedRef.current = null;
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("wheel", releasePin, { passive: true });
    container.addEventListener("touchstart", releasePin, { passive: true });
    container.addEventListener("keydown", releasePin);
    update();
    return () => {
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("wheel", releasePin);
      container.removeEventListener("touchstart", releasePin);
      container.removeEventListener("keydown", releasePin);
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [open, visibleIds, scrollNode]);

  const handleClose = () => {
    if (document.activeElement === searchRef.current && query.trim().length > 0) {
      setQuery("");
      return;
    }
    setOpen(false);
  };

  return (
    <Modal open={open} onClose={handleClose} title={t("settings.title")} size="lg" className="settings-modal">
      <div className="settings-shell">
        <aside className="settings-nav">
          <nav className="settings-nav__list" aria-label={t("settings.title")}>
            {matchingSections.map((section) => {
              const Icon = section.icon;
              return (
                <button
                  key={section.id}
                  ref={(node) => {
                    if (node) navRefs.current.set(section.id, node);
                    else navRefs.current.delete(section.id);
                  }}
                  type="button"
                  className={clsx("settings-nav__item", active === section.id && "is-active")}
                  aria-current={active === section.id ? "true" : undefined}
                  onClick={() => goToSection(section.id)}
                  onKeyDown={(event) => onNavKeyDown(event, section.id)}
                >
                  <span className="settings-nav__icon">
                    <LineIcon icon={Icon} size={16} aria-hidden="true" />
                  </span>
                  <span className="settings-nav__label">{section.title}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        <div className="settings-content">
          <div className="settings-search">
            <TextField
              ref={searchRef}
              className="settings-search__field"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("settings.search")}
              aria-label={t("settings.search")}
              spellCheck={false}
              autoComplete="off"
              icon={<LineIcon icon={Search} size={14} aria-hidden="true" />}
              trailing={
                hasQuery ? (
                  <IconButton
                    icon={X}
                    size="sm"
                    label={t("settings.searchClear")}
                    onClick={() => {
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                  />
                ) : undefined
              }
            />
          </div>

          <div className="settings-scroll" ref={setScrollNode}>
            {hasQuery && matchingSections.length === 0 ? (
              <div className="settings-empty" role="status">
                <span className="settings-empty__icon">
                  <LineIcon icon={SearchX} size={20} aria-hidden="true" />
                </span>
                <span>{t("settings.noResults")}</span>
              </div>
            ) : (
              matchingSections.map((section, index) => {
                const Icon = section.icon;
                const titleMatches = matcher(section.title);
                const rows = titleMatches ? section.rows : section.rows.filter(rowMatches);
                return (
                  <section
                    key={section.id}
                    className="settings-section"
                    data-settings-section={section.id}
                    aria-labelledby={"settings-heading-" + section.id}
                    style={{ "--settings-section-index": Math.min(index, 5) } as CSSProperties}
                  >
                    <div className="settings-section__head">
                      <LineIcon icon={Icon} size={14} aria-hidden="true" />
                      <h3 id={"settings-heading-" + section.id}>{section.title}</h3>
                    </div>
                    <div className="settings-section__body">
                      {rows.map((row) => (
                        <Fragment key={row.key}>{row.content}</Fragment>
                      ))}
                    </div>
                  </section>
                );
              })
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
});
