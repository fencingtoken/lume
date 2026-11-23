import { useEffect, useRef, useState } from "react";
import { Check, Minus, Plus, RotateCcw, SunMoon } from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { Modal } from "@/ui/Modal";
import { Switch } from "@/ui/Switch";
import { Segmented } from "@/ui/Segmented";
import { Button } from "@/ui/Button";
import { THEMES } from "@/app/theme";
import type { CodeFontId, DocWidth, Language, ThemePreference } from "@/types";
import { APP_VERSION } from "@/lib/defaults";

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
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

function Stepper({ value, min, max, step, onChange, suffix }: { value: number; min: number; max: number; step: number; onChange: (value: number) => void; suffix?: string }) {
  const t = useT();
  return (
    <div className="settings-stepper">
      <button type="button" className="settings-stepper__btn" disabled={value <= min} onClick={() => onChange(Math.max(min, value - step))} aria-label={t("settings.decrease")}>
        <Minus size={12} />
      </button>
      <span className="settings-stepper__value">
        {value}
        {suffix ? <span className="settings-stepper__suffix">{suffix}</span> : null}
      </span>
      <button type="button" className="settings-stepper__btn" disabled={value >= max} onClick={() => onChange(Math.min(max, value + step))} aria-label={t("settings.increase")}>
        <Plus size={12} />
      </button>
    </div>
  );
}

export function SettingsModal() {
  const t = useT();
  const open = useAppStore((state) => state.settingsOpen);
  const setOpen = useAppStore((state) => state.setSettingsOpen);
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const resetSettings = useAppStore((state) => state.resetSettings);
  const [ignoreText, setIgnoreText] = useState(settings.ignorePatterns.join(", "));
  const ignoreRef = useRef<HTMLTextAreaElement>(null);
  const ignoreTimer = useRef<number | null>(null);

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

  return (
    <Modal open={open} onClose={() => setOpen(false)} title={t("settings.title")} size="lg">
      <div className="settings">
        <section className="settings-section">
          <div className="settings-section__head">
            <SunMoon size={14} />
            <h3>{t("settings.appearance")}</h3>
          </div>
          <div className="theme-grid">
            <button
              type="button"
              className={"theme-card" + (settings.theme === "system" ? " is-active" : "")}
              onClick={() => updateSettings({ theme: "system" })}
            >
              <span className="theme-card__preview theme-card__preview--system">
                <span className="theme-card__half theme-card__half--light" />
                <span className="theme-card__half theme-card__half--dark" />
              </span>
              <span className="theme-card__name">
                {t("settings.theme.system")}
                {settings.theme === "system" ? <Check size={12} className="theme-card__check" /> : null}
              </span>
              <span className="theme-card__desc">{t("settings.theme.systemHint")}</span>
            </button>
            {THEMES.map((theme) => (
              <button
                key={theme.id}
                type="button"
                className={"theme-card" + (settings.theme === theme.id ? " is-active" : "")}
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
                  {settings.theme === theme.id ? <Check size={12} className="theme-card__check" /> : null}
                </span>
                <span className="theme-card__desc">{t(theme.descKey)}</span>
              </button>
            ))}
          </div>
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
        </section>

        <section className="settings-section">
          <div className="settings-section__head">
            <h3>{t("settings.groupReading")}</h3>
          </div>
          <Row label={t("settings.codeFontSize")}>
            <Stepper
              value={settings.codeFontSize}
              min={11}
              max={20}
              step={1}
              suffix="px"
              onChange={(codeFontSize) => updateSettings({ codeFontSize })}
            />
          </Row>
          <Row label={t("settings.docFontSize")}>
            <Stepper
              value={settings.docFontSize}
              min={13}
              max={22}
              step={1}
              suffix="px"
              onChange={(docFontSize) => updateSettings({ docFontSize })}
            />
          </Row>
          <Row label={t("settings.codeFontFamily")}>
            <Segmented<CodeFontId>
              value={settings.codeFontFamily}
              onChange={(codeFontFamily) => updateSettings({ codeFontFamily })}
              options={[
                { value: "jetbrains", label: "JetBrains" },
                { value: "system-mono", label: "System" },
                { value: "menlo", label: "Menlo" },
              ]}
            />
          </Row>
          <Row label={t("settings.docWidth")}>
            <Segmented<DocWidth>
              value={settings.docWidth}
              onChange={(docWidth) => updateSettings({ docWidth })}
              options={[
                { value: "narrow", label: t("settings.docWidth.narrow") },
                { value: "wide", label: t("settings.docWidth.wide") },
              ]}
            />
          </Row>
          <Row label={t("settings.wordWrap")}>
            <Switch checked={settings.wordWrap} onChange={(wordWrap) => updateSettings({ wordWrap })} label={t("settings.wordWrap")} />
          </Row>
          <Row label={t("settings.lineNumbers")}>
            <Switch checked={settings.lineNumbers} onChange={(lineNumbers) => updateSettings({ lineNumbers })} label={t("settings.lineNumbers")} />
          </Row>
          <Row label={t("settings.reduceMotion")}>
            <Switch checked={settings.reduceMotion} onChange={(reduceMotion) => updateSettings({ reduceMotion })} label={t("settings.reduceMotion")} />
          </Row>
        </section>

        <section className="settings-section">
          <div className="settings-section__head">
            <h3>{t("settings.files")}</h3>
          </div>
          <Row label={t("settings.outline")}>
            <Switch checked={settings.showOutline} onChange={(showOutline) => updateSettings({ showOutline })} label={t("settings.outline")} />
          </Row>
          <Row label={t("settings.showIgnored")}>
            <Switch checked={settings.showIgnored} onChange={(showIgnored) => updateSettings({ showIgnored })} label={t("settings.showIgnored")} />
          </Row>
          <div className="settings-field">
            <label className="settings-row__label" htmlFor="ignore-patterns">
              {t("settings.ignored")}
            </label>
            <textarea
              id="ignore-patterns"
              ref={ignoreRef}
              className="settings-textarea"
              value={ignoreText}
              rows={3}
              spellCheck={false}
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
            <span className="settings-row__hint">{t("settings.ignored.desc")}</span>
          </div>
        </section>

        <section className="settings-section settings-section--about">
          <div className="settings-about">
            <div>
              <div className="settings-about__name">Lume</div>
              <div className="settings-about__version">
                {t("settings.version")} {APP_VERSION} · {t("status.readOnly")}
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                if (window.confirm(t("settings.resetConfirm"))) resetSettings();
              }}
            >
              <RotateCcw size={13} />
              {t("settings.reset")}
            </Button>
          </div>
        </section>
      </div>
    </Modal>
  );
}
