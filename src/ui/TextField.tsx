import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import clsx from "clsx";

export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  icon?: ReactNode;
  trailing?: ReactNode;
  inputSize?: "sm" | "md";
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { icon, trailing, inputSize = "md", className, ...props },
  ref,
) {
  return (
    <div className={clsx("lm-textfield", "lm-textfield--" + inputSize, className)}>
      {icon ? <span className="lm-textfield__icon">{icon}</span> : null}
      <input ref={ref} className="lm-textfield__input" {...props} />
      {trailing ? <span className="lm-textfield__trailing">{trailing}</span> : null}
    </div>
  );
});
