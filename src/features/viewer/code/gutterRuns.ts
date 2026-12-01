/**
 * Gutter bars of consecutive changed lines read as one bar: each line's marker
 * knows whether the line above and below continue it (same kind), so its
 * rounded ends are only drawn where the run starts and stops.
 */

/** CSS classes for a line's place in its run (none for a single line). */
export function runClasses(up: boolean, down: boolean): string {
  return (up ? " is-join-up" : "") + (down ? " is-join-down" : "");
}

/**
 * For each line (1-based) the neighbours that continue its bar: same kind,
 * adjacent line, and a kind that draws a bar at all (`joinable`).
 */
export function runEdges<K>(kinds: ReadonlyMap<number, K>, joinable: (kind: K) => boolean): Map<number, { up: boolean; down: boolean }> {
  const out = new Map<number, { up: boolean; down: boolean }>();
  for (const [line, kind] of kinds) {
    if (!joinable(kind)) {
      out.set(line, { up: false, down: false });
      continue;
    }
    out.set(line, { up: kinds.get(line - 1) === kind, down: kinds.get(line + 1) === kind });
  }
  return out;
}
