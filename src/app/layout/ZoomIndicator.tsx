import { useZoomIndicator } from "@/app/hooks/useUiZoom";

/** A quiet "110%" pill after a zoom shortcut or menu command. */
export function ZoomIndicator() {
  const level = useZoomIndicator();
  if (level === null) return null;
  return (
    <div className="zoom-indicator" role="status" aria-live="polite" data-zoom-level={level}>
      {level}%
    </div>
  );
}
