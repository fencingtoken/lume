import clsx from "clsx";
import { Check, EllipsisVertical, ExternalLink, Hash, Link2, Save, Search, Table2, UserRoundPen, WrapText } from "lucide-react";
import { shortcut } from "@/lib/platform";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { JsonToolbarGroup } from "./json/JsonToolbar";
import type { JsonTools } from "./hooks/useJsonTools";
import type { SavePhase } from "./useFileSave";
import { LineIcon } from "@/ui/icon";

interface CodeToolbarProps {
  editable: boolean;
  dirty: boolean;
  savePhase: SavePhase;
  findOpen: boolean;
  goLineOpen: boolean;
  wordWrap: boolean;
  json: JsonTools;
  onSave: () => void;
  onFind: () => void;
  onOpenGoToLine: () => void;
  onCloseGoToLine: () => void;
  onToggleWrap: () => void;
  onCopyLineLink: () => void;
  onOpenExternal: () => void;
  /** Git blame toggle; disabledReason explains why this file has no annotations. */
  blame?: { open: boolean; disabledReason: string | null; onToggle: () => void };
  /** CSV / TSV / JSONL table preview toggle. */
  tabular?: { active: boolean; onToggle: () => void };
}

/**
 * Floating toolbar at the top-right of the code pane. It reserves no room above
 * line 1: it shows while the pointer is near it (hooks/useToolbarReveal.ts),
 * while it has focus, and while something it controls needs it on screen (the
 * find / go-to-line panels, the save feedback, the JSON tree it switches back
 * from). Otherwise the text under it is never covered.
 *
 * At rest a small hint (code-toolbar-hint) marks the corner, so the toolbar can
 * be found without knowing it exists: one glyph where the toolbar's last
 * button sits, gone as soon as the toolbar shows. It takes no pointer events
 * and no tab stop: hovering the corner already reveals the toolbar, and Tab
 * reaches the real buttons (:focus-within shows them).
 */
export function CodeToolbar({
  editable,
  dirty,
  savePhase,
  findOpen,
  goLineOpen,
  wordWrap,
  json,
  onSave,
  onFind,
  onOpenGoToLine,
  onCloseGoToLine,
  onToggleWrap,
  onCopyLineLink,
  onOpenExternal,
  blame,
  tabular,
}: CodeToolbarProps) {
  const t = useT();
  return (
    <>
      <div
        className={clsx(
          "code-toolbar",
          (findOpen || goLineOpen || savePhase === "saving" || savePhase === "saved" || json.jsonMode === "tree" || tabular?.active) &&
            "is-visible",
        )}
      >
        {editable ? (
          <>
            <IconButton
              icon={Save}
              size="sm"
              label={t("edit.save")}
              tip={t("edit.saveHint")}
              disabled={!dirty}
              onClick={onSave}
            />
            {savePhase === "saving" ? (
              <span className="code-save-state" role="status">
                {t("edit.saving")}
              </span>
            ) : savePhase === "saved" ? (
              <span className="code-save-state is-saved" role="status">
                <LineIcon icon={Check} size={12} />
                {t("edit.saved")}
              </span>
            ) : null}
            <span className="code-toolbar__separator" aria-hidden="true" />
          </>
        ) : null}
        <IconButton
          icon={Search}
          size="sm"
          label={t("code.find")}
          tip={t("code.find") + " · " + shortcut("mod+f")}
          active={findOpen}
          onClick={onFind}
        />
        <IconButton
          icon={Hash}
          size="sm"
          label={t("code.goToLine")}
          tip={t("code.goToLine") + " · " + shortcut("ctrl+g")}
          active={goLineOpen}
          aria-pressed={goLineOpen}
          onClick={() => {
            if (goLineOpen) onCloseGoToLine();
            else onOpenGoToLine();
          }}
        />
        <IconButton
          icon={WrapText}
          size="sm"
          label={t("code.wrap")}
          tip={t("code.wrap")}
          active={wordWrap}
          aria-pressed={wordWrap}
          onClick={onToggleWrap}
        />
        {blame ? (
          <IconButton
            icon={UserRoundPen}
            size="sm"
            label={t("blame.toggle")}
            tip={blame.disabledReason ?? t("blame.toggle") + " · " + shortcut("mod+alt+a")}
            active={blame.open && !blame.disabledReason}
            aria-pressed={blame.open && !blame.disabledReason}
            // aria-disabled instead of disabled: a disabled button gets no hover,
            // and the tooltip has to say why annotations are unavailable.
            aria-disabled={blame.disabledReason ? true : undefined}
            data-blame-toggle=""
            onClick={() => {
              if (!blame.disabledReason) blame.onToggle();
            }}
          />
        ) : null}
        {tabular ? (
          <IconButton
            icon={Table2}
            size="sm"
            label={tabular.active ? t("code.table.source") : t("code.table.toggle")}
            tip={tabular.active ? t("code.table.source") : t("code.table.toggle")}
            active={tabular.active}
            aria-pressed={tabular.active}
            data-tabular-toggle=""
            onClick={tabular.onToggle}
          />
        ) : null}
        {json.jsonFlavor ? (
          <JsonToolbarGroup
            flavor={json.jsonFlavor}
            validation={json.jsonState}
            editable={editable}
            treeMode={json.jsonMode === "tree"}
            onFormat={() => json.applyJsonTransform("format")}
            onMinify={() => json.applyJsonTransform("minify")}
            onValidate={json.validateJsonNow}
            onJumpToError={json.jumpToJsonError}
            onToggleTree={json.toggleJsonTree}
          />
        ) : null}
        <span className="code-toolbar__separator" aria-hidden="true" />
        <IconButton
          icon={Link2}
          size="sm"
          label={t("code.copyLineLink")}
          tip={t("code.copyLineLink")}
          onClick={onCopyLineLink}
        />
        <IconButton
          icon={ExternalLink}
          size="sm"
          label={t("code.openExternal")}
          tip={t("code.openExternal")}
          onClick={onOpenExternal}
        />
      </div>
      <span className="code-toolbar-hint" aria-hidden="true">
        {/* Vertical, so it does not read as the tab bar's "More" (…) right above. */}
        <LineIcon icon={EllipsisVertical} size={14} />
      </span>
    </>
  );
}
