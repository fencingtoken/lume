/**
 * Markdown text for inserted images and attachments. Pure, so it is unit
 * tested without a DOM: the file on disk is always plain Markdown.
 */

const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico", "tif", "tiff", "heic", "apng",
]);

function baseOf(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return clean.slice(clean.lastIndexOf("/") + 1);
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isImageName(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extOf(baseOf(path)));
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** "image-YYYYMMDD-HHmmss.png" in local time, for pasted image data. */
export function pastedImageName(date: Date = new Date()): string {
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `image-${day}-${time}.png`;
}

/**
 * Link destination for a relative path. CommonMark ends a bare destination at
 * whitespace and needs balanced parentheses, so such paths use the
 * angle-bracket form; "<" and ">" cannot appear inside it and are encoded.
 */
export function linkTarget(relative: string): string {
  const path = relative.replace(/\\/g, "/");
  if (!/[\s()<>]/.test(path)) return path;
  return "<" + path.replace(/</g, "%3C").replace(/>/g, "%3E") + ">";
}

/** Link text with the characters that would end or escape it backslashed. */
function escapeLabel(text: string): string {
  return text.replace(/([\\[\]])/g, "\\$1");
}

/** Alt text: the file name without its extension. */
export function altText(name: string): string {
  const base = baseOf(name);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/** "![alt](path)" for images, "[name](path)" for any other file. */
export function assetMarkdown(relative: string, image: boolean = isImageName(relative)): string {
  const name = baseOf(relative);
  const target = linkTarget(relative);
  return image ? `![${escapeLabel(altText(name))}](${target})` : `[${escapeLabel(name)}](${target})`;
}

/** Several dropped files: images one per line, other links separated by spaces. */
export function joinAssetMarkdown(relatives: readonly string[]): string {
  let out = "";
  relatives.forEach((relative, index) => {
    if (index > 0) out += isImageName(relative) || isImageName(relatives[index - 1]) ? "\n" : " ";
    out += assetMarkdown(relative);
  });
  return out;
}
