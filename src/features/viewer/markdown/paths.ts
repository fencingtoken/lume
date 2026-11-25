import { dirName, extName, baseName } from "@/lib/path";

/**
 * Link + asset resolution for rendered markdown.
 *
 * Rules:
 * - `#anchor`        scrolls inside the current document
 * - `http(s)/mailto` opens through the OS via openExternal
 * - relative `*.md`   opens in Lume (anchors are forwarded to the new document)
 * - other relative paths (images, text, source) open as a Lume tab
 * - nothing ever navigates the WebView
 */

export type LinkKind = "anchor" | "external" | "doc" | "file" | "other";

export interface ResolvedLink {
  kind: LinkKind;
  href: string;
  anchor?: string;
  path?: string;
}

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx", "mdown", "mkd"]);
const EXTERNAL_SCHEME = /^(?:https?|mailto|tel):/i;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

/** Collapses `.`/`..` segments into a clean absolute POSIX-ish path. */
export function normalizeAbsolutePath(value: string): string {
  const source = normalizeSlashes(value);
  const driveMatch = source.match(/^([A-Za-z]:)(\/.*)?$/);
  const drive = driveMatch ? driveMatch[1] : "";
  const rest = driveMatch ? (driveMatch[2] ?? "/") : source;
  const out: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return (drive ? drive : "") + "/" + out.join("/");
}

export function splitHref(href: string): { pathPart: string; anchor: string } {
  const hash = href.indexOf("#");
  if (hash < 0) return { pathPart: href, anchor: "" };
  const rawAnchor = href.slice(hash + 1);
  let anchor = rawAnchor;
  try {
    anchor = decodeURIComponent(rawAnchor);
  } catch {
    anchor = rawAnchor;
  }
  return { pathPart: href.slice(0, hash), anchor };
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Resolves a relative resource path against the directory of `basePath`. */
export function resolveResourcePath(relPath: string, basePath: string, workspacePath: string): string {
  const clean = normalizeSlashes(decodePath(relPath));
  if (clean.startsWith("/")) {
    return normalizeAbsolutePath(workspacePath + "/" + clean.replace(/^\/+/, ""));
  }
  return normalizeAbsolutePath(dirName(basePath) + "/" + clean);
}

export function isExternalUrl(url: string): boolean {
  return EXTERNAL_SCHEME.test(url) || url.startsWith("//");
}

export function classifyHref(href: string, basePath: string, workspacePath: string): ResolvedLink {
  const trimmed = href.trim();
  if (!trimmed) return { kind: "other", href };
  if (trimmed.startsWith("#")) {
    return { kind: "anchor", href: trimmed, anchor: splitHref(trimmed).anchor };
  }
  if (EXTERNAL_SCHEME.test(trimmed) || trimmed.startsWith("//")) {
    return { kind: "external", href: trimmed };
  }
  if (ANY_SCHEME.test(trimmed)) {
    return { kind: "other", href: trimmed };
  }

  const { pathPart, anchor } = splitHref(trimmed);
  const withoutQuery = pathPart.split("?")[0];
  if (!withoutQuery) {
    return anchor ? { kind: "anchor", href: trimmed, anchor } : { kind: "other", href: trimmed };
  }
  const absolute = resolveResourcePath(withoutQuery, basePath, workspacePath);
  const ext = extName(withoutQuery).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    return { kind: "doc", href: trimmed, path: absolute, anchor };
  }
  return { kind: "file", href: trimmed, path: absolute, anchor };
}

export interface ResolvedImage {
  src: string;
  absolute: string | null;
  relative: string;
  external: boolean;
}

/**
 * `toUrl` turns a local absolute path into a loadable URL (`fileUrl` in the
 * app); it is a parameter so this module stays free of the IPC layer.
 */
export function resolveImageSource(
  src: string,
  basePath: string,
  workspacePath: string,
  toUrl: (absolutePath: string) => string,
): ResolvedImage {
  const trimmed = src.trim();
  if (!trimmed) return { src: "", absolute: null, relative: "", external: false };
  if (isExternalUrl(trimmed) || trimmed.startsWith("data:") || trimmed.startsWith("lume:")) {
    return { src: trimmed, absolute: null, relative: trimmed, external: true };
  }
  // Like links, a local image drops its query: READMEs written for GitHub use
  // "logo.png?raw=true", and the query is not part of the file name.
  const pathPart = splitHref(trimmed).pathPart.split("?")[0];
  const absolute = resolveResourcePath(pathPart, basePath, workspacePath);
  return {
    src: toUrl(absolute),
    absolute,
    relative: baseName(absolute),
    external: false,
  };
}
