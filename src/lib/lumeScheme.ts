/**
 * Files the native lume:// scheme handler serves, with the Content-Type it
 * sends for each. This is the frontend's single copy of the allowlist in
 * src-tauri/src/files/protocol.rs (`serve` and `content_type`);
 * lumeScheme.test.ts fails when the two drift apart.
 *
 * MIME types are the ones the handler sends: spelled out in `content_type`
 * for media and PDF, otherwise the first mime_guess 2.0.5 entry.
 */

interface LumeSchemeType {
  /** Content-Type of the native response. */
  mime: string;
  /**
   * Binary preview type that is read as raw bytes over lume:// instead of
   * base64 IPC. The other entries are page assets (images, fonts, scripts)
   * loaded by previewed documents.
   */
  binary?: true;
}

const OGG = "audio/ogg";

export const LUME_SCHEME_TYPES: Readonly<Record<string, LumeSchemeType>> = {
  // Page assets for HTML and Markdown previews.
  png: { mime: "image/png" },
  jpg: { mime: "image/jpeg" },
  jpeg: { mime: "image/jpeg" },
  gif: { mime: "image/gif" },
  webp: { mime: "image/webp" },
  avif: { mime: "image/avif" },
  bmp: { mime: "image/bmp" },
  ico: { mime: "image/x-icon" },
  svg: { mime: "image/svg+xml" },
  html: { mime: "text/html" },
  htm: { mime: "text/html" },
  css: { mime: "text/css" },
  js: { mime: "text/javascript" },
  mjs: { mime: "application/javascript" },
  json: { mime: "application/json" },
  woff: { mime: "application/font-woff" },
  woff2: { mime: "font/woff2" },
  ttf: { mime: "font/ttf" },
  otf: { mime: "application/font-sfnt" },
  txt: { mime: "text/plain" },
  md: { mime: "text/markdown" },
  map: { mime: "text/plain" },
  // Binary previews.
  pdf: { mime: "application/pdf", binary: true },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", binary: true },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", binary: true },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", binary: true },
  xls: { mime: "application/vnd.ms-excel", binary: true },
  xlsm: { mime: "application/vnd.ms-excel.sheet.macroEnabled.12", binary: true },
  xlsb: { mime: "application/vnd.ms-excel.sheet.binary.macroEnabled.12", binary: true },
  ods: { mime: "application/vnd.oasis.opendocument.spreadsheet", binary: true },
  mp4: { mime: "video/mp4", binary: true },
  m4v: { mime: "video/mp4", binary: true },
  mov: { mime: "video/quicktime", binary: true },
  webm: { mime: "video/webm", binary: true },
  mkv: { mime: "video/x-matroska", binary: true },
  mp3: { mime: "audio/mpeg", binary: true },
  m4a: { mime: "audio/mp4", binary: true },
  aac: { mime: "audio/aac", binary: true },
  wav: { mime: "audio/wav", binary: true },
  flac: { mime: "audio/flac", binary: true },
  // Ogg Opus files use the Ogg container type (RFC 7845).
  ogg: { mime: OGG, binary: true },
  oga: { mime: OGG, binary: true },
  opus: { mime: OGG, binary: true },
};

const has = (ext: string) => Object.prototype.hasOwnProperty.call(LUME_SCHEME_TYPES, ext);

/** Lowercased extension of the last path segment; "" for none or a dotfile. */
function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Content-Type lume:// sends for a (case-insensitive) extension, if it serves it. */
export function lumeSchemeMime(extension: string): string | undefined {
  const ext = extension.toLowerCase();
  return has(ext) ? LUME_SCHEME_TYPES[ext].mime : undefined;
}

/** True when lume:// serves this file, so a preview can skip base64 IPC. */
export function servedByFileProtocol(path: string): boolean {
  const ext = extensionOf(path);
  return has(ext) && LUME_SCHEME_TYPES[ext].binary === true;
}
