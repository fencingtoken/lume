import { ShieldAlert } from "lucide-react";
import { useT } from "@/i18n";
import type { JsonValidation } from "./jsonUtils";
import { LineIcon } from "@/ui/icon";

type JsonError = Extract<JsonValidation, { status: "invalid" }>["error"];

/** Where the JSON document is invalid; jumps there on click. */
export function JsonErrorChip({ error, onJump }: { error: JsonError; onJump: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className="code-json-error"
      title={error.message}
      aria-label={t("code.json.invalidHint")}
      onClick={onJump}
    >
      <LineIcon icon={ShieldAlert} size={14} aria-hidden="true" />
      <span className="code-json-error__where">
        {t("code.json.lineColumn", {
          line: error.line,
          column: error.column,
        })}
      </span>
      <span className="code-json-error__msg">{error.message}</span>
    </button>
  );
}
