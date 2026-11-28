export function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return index >= 0 ? clean.slice(index + 1) : clean;
}

export function dirName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return index > 0 ? clean.slice(0, index) : clean;
}

export function extName(path: string): string {
  const name = baseName(path);
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index + 1).toLowerCase() : "";
}

export function joinPath(dir: string, rel: string): string {
  const normalizedRel = rel.replace(/^\.\//, "").replace(/\\/g, "/");
  if (/^(https?:|data:|blob:|lume:|\/)/.test(normalizedRel)) return normalizedRel;
  const separator = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  const trimmed = dir.replace(/[\\/]+$/, "");
  return trimmed + separator + normalizedRel;
}

export function relativePath(root: string, target: string): string {
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedTarget = target.replace(/\\/g, "/");
  if (normalizedTarget === normalizedRoot) return "";
  if (normalizedTarget.startsWith(normalizedRoot + "/")) {
    return normalizedTarget.slice(normalizedRoot.length + 1);
  }
  return normalizedTarget;
}

export function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

export function compactHomePath(path: string): string {
  const normalized = normalizeSlashes(path);
  const match = normalized.match(/^\/Users\/[^/]+/);
  if (match) return normalized.replace(match[0], "~");
  const winMatch = normalized.match(/^[A-Za-z]:\/Users\/[^/]+/);
  if (winMatch) return normalized.replace(winMatch[0], "~");
  return normalized;
}

/**
 * Location line for a list row whose title is already the folder name: the
 * home-compacted parent directory when the last segment repeats the title,
 * otherwise the whole path. Split into a shrinkable head and the last segment
 * so CSS can ellipsize the middle ("~/Project/ac…/widgets") instead of the end.
 */
export function locationParts(path: string, title: string): { head: string; tail: string } {
  let display = compactHomePath(path).replace(/\/+$/, "");
  if (baseName(display) === title) {
    const parent = dirName(display);
    // A lone "~" or "/" says nothing; keep "~/atlas" whole instead.
    if (parent !== display && parent !== "~" && /[\/][^\/]+$/.test(parent)) display = parent;
  }
  const index = display.lastIndexOf("/");
  if (index < 0) return { head: "", tail: display };
  return { head: display.slice(0, index + 1), tail: display.slice(index + 1) };
}

export function isWithin(root: string, path: string): boolean {
  const a = normalizeSlashes(root).replace(/\/+$/, "").toLowerCase();
  const b = normalizeSlashes(path).toLowerCase();
  return b === a || b.startsWith(a + "/");
}

export function isAbsoluteLike(value: string): boolean {
  return /^(\/|[A-Za-z]:[\\/]|https?:|data:|blob:|lume:|asset:)/.test(value);
}

/**
 * Predicate for "this absolute path is one of these root-relative paths, or lies
 * under one of them". Matching is by suffix and case-insensitive, so it holds
 * for any spelling of the root (a symlinked workspace path and the canonical
 * root a watcher reports).
 */
export function changedPathMatcher(relPaths: readonly string[]): (path: string) => boolean {
  const needles = relPaths
    .map((rel) => normalizeSlashes(rel).replace(/^\/+|\/+$/g, "").toLowerCase())
    .filter((rel) => rel.length > 0 && rel !== ".")
    .map((rel) => "/" + rel);
  if (needles.length === 0) return () => false;
  return (path) => {
    const haystack = normalizeSlashes(path).toLowerCase();
    return needles.some((needle) => haystack.endsWith(needle) || haystack.includes(needle + "/"));
  };
}
