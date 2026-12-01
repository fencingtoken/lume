import { useRef, type CSSProperties } from "react";
import { OutlinePanel } from "@/features/outline/OutlinePanel";
import { useDrawerMotion } from "./drawerMotion";

interface OutlineDrawerProps {
  open: boolean;
  /** Renders nothing without a workspace, even mid-exit. */
  hasWorkspace: boolean;
  width: number;
}

/**
 * Right-edge outline panel; slides in from the window edge (drawerMotion.ts).
 * Inset, not overlay: its panel background is translucent, so it must never
 * pass over the document while it moves.
 */
export function OutlineDrawer({ open, hasWorkspace, width }: OutlineDrawerProps) {
  const ref = useRef<HTMLElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const shown = useDrawerMotion(ref, layerRef, open && hasWorkspace, "x", { placement: "inset" });
  if (!shown || !hasWorkspace) return null;
  return (
    <aside
      ref={ref}
      className={"app-outline" + (open ? "" : " is-closing")}
      style={{ width, "--outline-width": width + "px" } as CSSProperties}
    >
      <div className="app-outline__layer" ref={layerRef}>
        <OutlinePanel />
      </div>
    </aside>
  );
}
