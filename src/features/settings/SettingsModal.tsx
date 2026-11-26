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
  Info,
  Minus,
  Plus,
  RotateCcw,
  Search,
  SearchX,
  Shield,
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
import { THEMES } from "@/lib/theme";
import type { CodeFontId, DocWidth, Language, ThemePreference } from "@/types";
import { APP_VERSION } from "@/lib/defaults";
import { UI_ZOOM_DEFAULT, UI_ZOOM_LEVELS } from "@/lib/uiZoom";
import { normalizeUiTextSize, UI_TEXT_SIZES, type UiTextSize } from "@/lib/uiTextSize";
import { LineIcon } from "@/ui/icon";
import { TerminalGlyph } from "@/features/terminal/TerminalGlyph";

const UI_TEXT_SIZE_LABELS: Record<UiTextSize, TKey> = {
  small: "settings.uiTextSize.small",
  standard: "settings.uiTextSize.standard",
  large: "settings.uiTextSize.large",
};

type SectionId = "appearance" | "reading" | "code" | "terminal" | "privacy" | "about";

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

const SECTION_IDS: SectionId[] = ["appearance", "reading", "code", "terminal", "privacy", "about"];

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row__text">
        <span className="settings-row__label">{label}</span>
        {hint ? <span className="settings-row__hint">{hint}</span> : null}
      </div>
      <div className="settings-row__control">{children}</div>
    </div>
  );
}

function Block({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="settings-block">
      <div className="settings-block__head">
        <span className="settings-row__label">{label}</span>
        {hint ? <span className="settings-row__hint">{hint}</span> : null}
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
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  suffix?: string;
  label: string;
}) {
  const t = useT();
  return (
    <div className="settings-stepper" role="group" aria-label={label}>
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

function keywordsFor(keys: TKey[], t: (key: TKey, params?: Record<string, string | number>) => string): string[] {
  return keys.map((key) => t(key));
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
  ];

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
            <Block label={t("settings.theme")} hint={t("settings.theme.systemHint")}>
              <div className="theme-grid" role="group" aria-label={t("settings.theme")}>
                <button
                  type="button"
                  className={clsx("theme-card", settings.theme === "system" && "is-active")}
                  data-theme="system"
                  aria-pressed={settings.theme === "system"}
                  onClick={() => updateSettings({ theme: "system" })}
                >
                  <span className="theme-card__preview theme-card__preview--system">
                    <span className="theme-card__half theme-card__half--light" />
                    <span className="theme-card__half theme-card__half--dark" />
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
            </Block>
          ),
        },
        {
          key: "language",
          label: t("settings.language"),
          keywords: [t("settings.language.zh"), t("settings.language.en")],
          content: (
            <Row label={t("settings.language")}>
              <Segmented<Language>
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
          key: "ui-zoom",
          label: t("settings.uiZoom"),
          hint: t("settings.uiZoom.desc"),
          keywords: ["zoom", "scale", "size", "缩放", "放大", "缩小"],
          content: (
            <Block label={t("settings.uiZoom")} hint={t("settings.uiZoom.desc")}>
              <div className="settings-zoom" data-ui-zoom-control>
                <Segmented<string>
                  size="sm"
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
          key: "ui-text-size",
          label: t("settings.uiTextSize"),
          hint: t("settings.uiTextSize.desc"),
          keywords: ["text", "font", "size", "small", "large", "文字", "字号", "大小"],
          content: (
            <Row label={t("settings.uiTextSize")} hint={t("settings.uiTextSize.desc")}>
              <div data-ui-text-size-control>
                <Segmented<UiTextSize>
                  value={normalizeUiTextSize(settings.uiTextSize)}
                  onChange={(uiTextSize) => updateSettings({ uiTextSize })}
                  options={UI_TEXT_SIZES.map((size) => ({ value: size, label: t(UI_TEXT_SIZE_LABELS[size]) }))}
                />
              </div>
            </Row>
          ),
        },
        {
          key: "reduce-motion",
          label: t("settings.reduceMotion"),
          keywords: keywordsFor(["settings.reduceMotion"], t),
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
        {
          key: "tab-bar-wrap",
          label: t("settings.tabBarWrap"),
          hint: t("settings.tabBarWrap.desc"),
          keywords: ["tabs", "wrap", "多行", "换行", "标签"],
          content: (
            <Row label={t("settings.tabBarWrap")} hint={t("settings.tabBarWrap.desc")}>
              <Switch
                checked={settings.tabBarMode === "wrap"}
                onChange={(wrap) => updateSettings({ tabBarMode: wrap ? "wrap" : "scroll" })}
                label={t("settings.tabBarWrap")}
              />
            </Row>
          ),
        },
        {
          key: "material",
          label: t("settings.material"),
          hint: t("settings.material.desc"),
          keywords: ["transparency", "opacity", "material"],
          content: (
            <Block label={t("settings.material")} hint={t("settings.material.desc")}>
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
                    aria-valuetext={t("settings.material.value", { value: materialPercent })}
                    onChange={(event) => updateSettings({ materialOpacity: Number(event.target.value) / 100 })}
                  />
                </span>
                <span className="settings-slider__value">{t("settings.material.value", { value: materialPercent })}</span>
              </div>
            </Block>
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
          content: (
            <Row label={t("settings.docWidth")}>
              <Segmented<DocWidth>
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
          key: "markdown-default-mode",
          label: t("settings.markdownDefaultMode"),
          hint: t("settings.markdownDefaultMode.desc"),
          keywords: ["markdown", "preview", "edit", "source"],
          content: (
            <Row
              label={t("settings.markdownDefaultMode")}
              hint={t("settings.markdownDefaultMode.desc")}
            >
              <Segmented<"preview" | "split" | "edit">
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
          keywords: ["markdown", "live", "preview", "plain", "wysiwyg", "obsidian"],
          content: (
            <Row label={t("settings.markdownEditStyle")} hint={t("settings.markdownEditStyle.desc")}>
              <Segmented<"live" | "plain">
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
        {
          key: "outline",
          label: t("settings.outline"),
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
      id: "code",
      title: t("settings.nav.code"),
      icon: Code2,
      rows: [
        {
          key: "code-font-family",
          label: t("settings.codeFontFamily"),
          keywords: [t("settings.codeFont.jetbrains"), t("settings.codeFont.system-mono"), t("settings.codeFont.menlo")],
          content: (
            <Row label={t("settings.codeFontFamily")}>
              <Segmented<CodeFontId>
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
          key: "code-font-size",
          label: t("settings.codeFontSize"),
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
          key: "word-wrap",
          label: t("settings.wordWrap"),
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
        {
          key: "editable-text",
          label: t("edit.editableText"),
          hint: t("edit.editableTextDesc"),
          keywords: ["edit", "write", "save", "read-only", "editing", t("edit.save")],
          content: (
            <Row label={t("edit.editableText")} hint={t("edit.editableTextDesc")}>
              <Switch
                checked={settings.editableText}
                onChange={(editableText) => updateSettings({ editableText })}
                label={t("edit.editableText")}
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
          key: "terminal-height",
          label: t("terminal.title"),
          hint: t("settings.terminalHint"),
          keywords: ["height", "resize", t("terminal.hide")],
          content: (
            <div className="settings-row">
              <div className="settings-row__text">
                <span className="settings-row__hint">{t("settings.terminalHint")}</span>
              </div>
              <div className="settings-row__control">
                <Stepper
                  label={t("terminal.title")}
                  value={settings.terminalHeight}
                  min={180}
                  max={480}
                  step={20}
                  suffix="px"
                  onChange={(terminalHeight) => updateSettings({ terminalHeight })}
                />
              </div>
            </div>
          ),
        },
        {
          key: "terminal-font-size",
          label: t("settings.terminalFontSize"),
          keywords: ["font", "size", "字号", "字体"],
          content: (
            <Row label={t("settings.terminalFontSize")}>
              <Stepper
                label={t("settings.terminalFontSize")}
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
      ],
    },
    {
      id: "privacy",
      title: t("settings.nav.privacy"),
      icon: Shield,
      rows: [
        {
          key: "ignored",
          label: t("settings.ignored"),
          hint: t("settings.ignored.desc"),
          keywords: [t("settings.showIgnored")],
          content: (
            <Block label={t("settings.ignored")} hint={t("settings.ignored.desc")}>
              <textarea
                id="ignore-patterns"
                ref={ignoreRef}
                className="settings-textarea"
                value={ignoreText}
                rows={3}
                spellCheck={false}
                placeholder={t("settings.ignored.desc")}
                aria-label={t("settings.ignored")}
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
        {
          key: "show-ignored",
          label: t("settings.showIgnored"),
          keywords: [t("settings.ignored")],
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
          key: "auto-refresh",
          label: t("settings.autoRefresh"),
          hint: t("settings.autoRefresh.desc"),
          keywords: [t("watch.updated"), "watch", "refresh", "external"],
          content: (
            <Row label={t("settings.autoRefresh")} hint={t("settings.autoRefresh.desc")}>
              <Switch
                checked={settings.autoRefresh}
                onChange={(autoRefresh) => updateSettings({ autoRefresh })}
                label={t("settings.autoRefresh")}
              />
            </Row>
          ),
        },
        {
          key: "read-only-note",
          label: t("status.readOnly"),
          keywords: [t("app.tagline")],
          content: (
            <div className="settings-note" role="note">
              <LineIcon icon={ShieldCheck} size={14} aria-hidden="true" />
              <span>
                <strong>{t("status.readOnly")}</strong> · {t("app.tagline")}
              </span>
            </div>
          ),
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
          keywords: [APP_VERSION, t("settings.version"), t("settings.reset"), t("settings.resetDesc"), "Lume"],
          content: (
            <div className="settings-about">
              <div className="settings-about__brand">
                <span className="settings-about__mark" aria-hidden="true">
                  L
                </span>
                <div>
                  <div className="settings-about__name">Lume</div>
                  <div className="settings-about__meta">
                    {t("settings.version")} {APP_VERSION} · {t("status.readOnly")}
                  </div>
                  <p className="settings-about__tagline">{t("app.tagline")}</p>
                </div>
              </div>
              <div className="settings-about__footer">
                <p className="settings-row__hint">{t("settings.resetDesc")}</p>
                <Button
                  variant="ghost"
                  size="sm"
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

  const goToSection = (id: SectionId) => {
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
      setActive((previous) => (previous === next ? previous : next));
    };
    const onScroll = () => {
      if (frame === 0) frame = window.requestAnimationFrame(update);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    update();
    return () => {
      container.removeEventListener("scroll", onScroll);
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
