import clsx from "clsx";
import { shortcut } from "@/lib/platform";

export function Kbd({ keys, className }: { keys: string; className?: string }) {
  return <kbd className={clsx("lm-kbd", className)}>{shortcut(keys)}</kbd>;
}
