import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { CornerDownLeft, Hash } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { TextField } from "@/ui/TextField";
import { LineIcon } from "@/ui/icon";

interface GoToLineProps {
  totalLines: number;
  onJump: (line: number) => void;
  onClose: () => void;
}

export function GoToLine({ totalLines, onJump, onClose }: GoToLineProps) {
  const t = useT();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  function submit() {
    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setInvalid(true);
      return;
    }
    onJump(parsed);
  }

  return (
    <div className="code-goto" role="dialog" aria-label={t("code.goToLine")}>
      <TextField
        ref={inputRef}
        inputSize="sm"
        className={clsx("code-goto__field", invalid && "is-invalid")}
        placeholder={t("code.goToLinePlaceholder")}
        aria-label={t("code.goToLine")}
        value={value}
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        icon={<LineIcon icon={Hash} size={14} />}
        trailing={<span className="code-goto__hint">{t("code.lineHint", { max: totalLines })}</span>}
        onChange={(event) => {
          setValue(event.target.value);
          setInvalid(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
      />
      <IconButton
        icon={CornerDownLeft}
        size="sm"
        label={t("code.goToLine")}
        tip={t("code.goToLine")}
        onClick={submit}
      />
    </div>
  );
}
