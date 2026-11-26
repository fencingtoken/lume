import clsx from "clsx";

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  /** Id of an element that describes the switch, e.g. a settings row hint. */
  "aria-describedby"?: string;
}

export function Switch({ checked, onChange, label, disabled, "aria-describedby": ariaDescribedBy }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      className={clsx("lm-switch", checked && "is-on")}
      onClick={() => onChange(!checked)}
    >
      <span className="lm-switch__thumb" />
    </button>
  );
}
