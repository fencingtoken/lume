/**
 * Pasted image data -> bytes to save. PNG is kept as is; GIF and SVG keep their
 * own format (animation, vectors); everything else (TIFF from macOS
 * screenshots, JPEG, WebP, BMP…) is re-encoded as PNG through a canvas. WebKit
 * decodes TIFF natively, so a screenshot copied with Cmd+Ctrl+Shift+4 works.
 */

const KEEP_FORMAT: Record<string, string> = {
  "image/png": "png",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

const ENCODED_FALLBACK: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export interface EncodedImage {
  bytes: Uint8Array;
  /** Extension for the saved file, without the dot. */
  extension: string;
}

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

async function decode(blob: Blob): Promise<CanvasImageSource & { width: number; height: number }> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      // WebKit versions without TIFF support in createImageBitmap: try <img>.
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function toPng(blob: Blob): Promise<Uint8Array> {
  const source = await decode(blob);
  const width = "naturalWidth" in source ? (source as HTMLImageElement).naturalWidth : source.width;
  const height = "naturalHeight" in source ? (source as HTMLImageElement).naturalHeight : source.height;
  if (!width || !height) throw new Error("empty image");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no canvas");
  context.drawImage(source, 0, 0);
  if ("close" in source && typeof source.close === "function") source.close();
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("PNG encoding failed");
  return blobBytes(png);
}

export async function encodePastedImage(blob: Blob): Promise<EncodedImage> {
  const type = blob.type.toLowerCase();
  const keep = KEEP_FORMAT[type];
  if (keep) return { bytes: await blobBytes(blob), extension: keep };
  try {
    return { bytes: await toPng(blob), extension: "png" };
  } catch (error) {
    const fallback = ENCODED_FALLBACK[type];
    if (fallback) return { bytes: await blobBytes(blob), extension: fallback };
    throw error;
  }
}

/**
 * The image in a clipboard or drop payload, if pasting it is what the user
 * means. Text wins when there is any (copying from Word or Pages also puts a
 * picture of the text on the pasteboard). PNG is preferred over TIFF.
 */
export function pastedImageFile(data: DataTransfer | null, ignoreText = false): File | null {
  if (!data) return null;
  if (!ignoreText && (data.getData("text/plain") ?? "").trim() !== "") return null;
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || !item.type.toLowerCase().startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      if (file.type.toLowerCase().startsWith("image/")) files.push(file);
    }
  }
  return files.find((file) => file.type === "image/png") ?? files[0] ?? null;
}
