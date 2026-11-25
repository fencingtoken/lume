import { AlignLeft, ListTree, Minimize2, ShieldAlert, ShieldCheck } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import type { JsonFlavor } from "./jsonFlavor";
import type { JsonValidation } from "./jsonUtils";
import { LineIcon } from "@/ui/icon";

interface JsonStatusProps {
  validation: JsonValidation;
  flavor: JsonFlavor;
  onValidate: () => void;
  onJumpToError: () => void;
}

/** Auto-validating JSON status chip: "Valid", "JSONC", or "Line n:m". */
export function JsonStatus({ validation, flavor, onValidate, onJumpToError }: JsonStatusProps) {
  const t = useT();
  if (validation.status === "valid") {
    const hint = flavor === "jsonc" ? t("code.json.validJsoncHint") : t("code.json.validHint");
    return (
      <button
        type="button"
        className="code-json-status is-valid"
        aria-label={hint}
        title={hint}
        data-tip={hint}
        onClick={onValidate}
      >
        <LineIcon icon={ShieldCheck} size={12} aria-hidden="true" />
        <span>{t("code.json.valid")}</span>
      </button>
    );
  }
  if (validation.status === "invalid") {
    const error = validation.error;
    const where = t("code.json.invalidAt", { line: error.line, column: error.column });
    const hint = where + " — " + error.message;
    return (
      <button
        type="button"
        className="code-json-status is-invalid"
        aria-label={t("code.json.invalidHint")}
        title={hint}
        data-tip={hint}
        onClick={onJumpToError}
      >
        <LineIcon icon={ShieldAlert} size={12} aria-hidden="true" />
        <span>{where}</span>
      </button>
    );
  }
  return (
    <span className="code-json-status is-pending" role="status">
      {t("code.json.checking")}
    </span>
  );
}

export interface JsonToolbarGroupProps {
  flavor: JsonFlavor;
  validation: JsonValidation;
  editable: boolean;
  treeMode: boolean;
  onFormat: () => void;
  onMinify: () => void;
  onValidate: () => void;
  onJumpToError: () => void;
  onToggleTree: () => void;
}

/** JSON-only toolbar cluster: format, minify, validation status and tree toggle. */
export function JsonToolbarGroup({
  flavor,
  validation,
  editable,
  treeMode,
  onFormat,
  onMinify,
  onValidate,
  onJumpToError,
  onToggleTree,
}: JsonToolbarGroupProps) {
  const t = useT();
  const invalid = validation.status === "invalid";
  const valid = validation.status === "valid";
  const disabledReason = !editable ? t("code.json.readOnlyFormat") : invalid ? t("code.json.invalidFormatHint") : null;
  const formatHint =
    flavor === "jsonc" ? t("code.json.formatHintJsonc") : t("code.json.formatHint");
  const minifyHint =
    flavor === "jsonc" ? t("code.json.minifyHintJsonc") : t("code.json.minifyHint");
  const formatTitle = disabledReason ?? formatHint;
  const minifyTitle = disabledReason ?? minifyHint;
  const treeTitle = valid ? t("code.json.treeHint") : t("code.json.treeInvalidHint");
  const tooltip = (enabled: boolean) => (enabled ? undefined : false);

  return (
    <>
      <span className="code-toolbar__separator" aria-hidden="true" />
      <div className="code-json-group" role="group" aria-label={t("code.json.tools")}>
        {flavor === "jsonc" ? (
          <span className="code-json-flavor" title={t("code.json.commentsDropped")}>
            {t("code.json.flavorJsonc")}
          </span>
        ) : null}
        <IconButton
          icon={AlignLeft}
          size="sm"
          label={t("code.json.format")}
          tip={tooltip(Boolean(disabledReason) === false)}
          title={formatTitle}
          disabled={Boolean(disabledReason)}
          onClick={onFormat}
        />
        <IconButton
          icon={Minimize2}
          size="sm"
          label={t("code.json.minify")}
          tip={tooltip(Boolean(disabledReason) === false)}
          title={minifyTitle}
          disabled={Boolean(disabledReason)}
          onClick={onMinify}
        />
        <JsonStatus
          validation={validation}
          flavor={flavor}
          onValidate={onValidate}
          onJumpToError={onJumpToError}
        />
        <IconButton
          icon={ListTree}
          size="sm"
          label={t("code.json.tree")}
          tip={tooltip(valid)}
          title={treeTitle}
          active={treeMode}
          aria-pressed={treeMode}
          disabled={!valid}
          onClick={onToggleTree}
        />
      </div>
    </>
  );
}
