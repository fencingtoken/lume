import clsx from "clsx";
import { Check, ExternalLink, Hash, Link2, Save, Search, WrapText } from "lucide-react";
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
}

/** Floating toolbar at the top-right of the code pane. */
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
}: CodeToolbarProps) {
  const t = useT();
  return (
    <div
      className={clsx(
        "code-toolbar",
        (findOpen || goLineOpen || editable || Boolean(json.jsonFlavor)) && "is-visible",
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
        tip={t("code.find")}
        active={findOpen}
        onClick={onFind}
      />
      <IconButton
        icon={Hash}
        size="sm"
        label={t("code.goToLine")}
        tip={t("code.goToLine")}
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
  );
}
