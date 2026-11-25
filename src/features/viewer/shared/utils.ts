interface NativeBase64 {
  fromBase64?: (base64: string) => Uint8Array<ArrayBuffer>;
}

/**
 * Decode a base64 payload from the Rust binary-read command. Native decoding
 * (WebKit 18.2+) is several times faster than the atob loop and skips the
 * intermediate binary string, which matters for reads of up to 64 MB.
 */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const native = (Uint8Array as unknown as NativeBase64).fromBase64;
  if (typeof native === "function") {
    try {
      return native.call(Uint8Array, base64);
    } catch {
      // Fall back to atob, which reports malformed input the same way as before.
    }
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * The ArrayBuffer behind `bytes`, without copying when the view spans all of
 * it (always true for base64ToBytes output). Only for consumers that never
 * mutate or transfer the buffer: the bytes stay shared with React state.
 */
export function wholeArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = bytes.buffer as ArrayBuffer;
  if (bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength) return buffer;
  return buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes + ":" + String(rest).padStart(2, "0");
}
