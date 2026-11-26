import { useEffect, useState } from "react";

/** Follows the resolved theme mode written by the shell's theme hook. */
export function useDocumentDark(): boolean {
  const [dark, setDark] = useState<boolean>(
    () => typeof document === "undefined" || document.documentElement.dataset.mode !== "light",
  );
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setDark(root.dataset.mode !== "light");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["data-mode"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}
