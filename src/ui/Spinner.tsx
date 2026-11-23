import clsx from "clsx";

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return <span className={clsx("lm-spinner", className)} style={{ width: size, height: size }} aria-hidden="true" />;
}
