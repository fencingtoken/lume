/**
 * Minimal ID3v2 (2.2 / 2.3 / 2.4) reader for the audio title line: only the
 * title, artist and album text frames. Works on a truncated prefix of the file;
 * frames past the end of the buffer are simply not found.
 */

export interface AudioTags {
  title?: string;
  artist?: string;
  album?: string;
}

/** Bytes worth reading from the start of a file to find the text frames. */
export const ID3_PREFIX_BYTES = 128 * 1024;

const FRAMES: Record<string, keyof AudioTags> = {
  TIT2: "title",
  TPE1: "artist",
  TALB: "album",
  TT2: "title",
  TP1: "artist",
  TAL: "album",
};

function syncsafe(bytes: Uint8Array, at: number): number {
  return ((bytes[at] & 0x7f) << 21) | ((bytes[at + 1] & 0x7f) << 14) | ((bytes[at + 2] & 0x7f) << 7) | (bytes[at + 3] & 0x7f);
}

function uint(bytes: Uint8Array, at: number, length: number): number {
  let value = 0;
  for (let index = 0; index < length; index += 1) value = value * 256 + bytes[at + index];
  return value;
}

function decode(label: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return "";
  }
}

/** Decodes one text frame body: encoding byte, then the (possibly multi-value) text. */
export function decodeTextFrame(body: Uint8Array): string {
  if (body.length < 2) return "";
  const encoding = body[0];
  let data = body.subarray(1);
  let text: string;
  if (encoding === 1 || encoding === 2) {
    let label = encoding === 2 ? "utf-16be" : "utf-16le";
    if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
      label = "utf-16be";
      data = data.subarray(2);
    } else if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
      label = "utf-16le";
      data = data.subarray(2);
    }
    text = decode(label, data);
  } else if (encoding === 3) {
    text = decode("utf-8", data);
  } else {
    text = decode("latin1", data);
  }
  // v2.4 separates multiple values with NUL; a BOM can repeat per value.
  return text
    .split("\u0000")
    .map((part) => part.replace(/^\ufeff/, "").trim())
    .filter(Boolean)
    .join(" / ");
}

/** Parses the leading ID3v2 tag, or returns null when there is none. */
export function parseId3(bytes: Uint8Array): AudioTags | null {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;
  const major = bytes[3];
  if (major < 2 || major > 4) return null;
  const flags = bytes[5];
  const end = Math.min(bytes.length, 10 + syncsafe(bytes, 6));
  let offset = 10;
  if (flags & 0x40 && major >= 3) {
    // Extended header: v2.3 size excludes its own 4 bytes, v2.4 includes them.
    offset += major === 3 ? 4 + uint(bytes, offset, 4) : syncsafe(bytes, offset);
  }
  const idLength = major === 2 ? 3 : 4;
  const headerLength = major === 2 ? 6 : 10;
  const tags: AudioTags = {};
  while (offset + headerLength <= end) {
    const id = String.fromCharCode(...bytes.subarray(offset, offset + idLength));
    if (!/^[A-Z0-9]+$/.test(id)) break; // padding
    const size =
      major === 2 ? uint(bytes, offset + 3, 3) : major === 4 ? syncsafe(bytes, offset + 4) : uint(bytes, offset + 4, 4);
    const bodyStart = offset + headerLength;
    const bodyEnd = bodyStart + size;
    if (size <= 0 || bodyEnd > end) break;
    const field = FRAMES[id];
    if (field && !tags[field]) {
      const text = decodeTextFrame(bytes.subarray(bodyStart, bodyEnd));
      if (text) tags[field] = text;
    }
    offset = bodyEnd;
  }
  return tags;
}
