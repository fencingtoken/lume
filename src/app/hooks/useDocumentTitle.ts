import { useEffect } from "react";
import type { Tab } from "@/types";

/** Window title follows the focused tab. */
export function useDocumentTitle(focusedTab: Tab | null): void {
  useEffect(() => {
    if (!focusedTab || focusedTab.target.kind === "commit") {
      document.title = "Lume";
      return;
    }
    const name =
      focusedTab.target.kind === "file"
        ? focusedTab.target.path.split(/[\\/]/).pop()
        : focusedTab.target.kind === "file-rev"
          ? focusedTab.title
          : focusedTab.title + " · Diff";
    document.title = name ? name + " — Lume" : "Lume";
  }, [focusedTab]);
}
