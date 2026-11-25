import type { TFn } from "@/i18n";

/** Byte limit for one name on macOS volumes, checked in UTF-8 like the native side. */
const NAME_BYTES = 255;
const utf8 = new TextEncoder();

/** Lume never touches Git metadata; macOS volumes treat ".GIT" as ".git". */
function isGitName(name: string): boolean {
  return name.toLowerCase() === ".git";
}

export function validateName(t: TFn, value: string): string | null {
  const name = value.trim();
  if (!name || name === "." || name === ".." || /[\\/]/.test(name) || name.includes("\0")) {
    return t("file.invalidName");
  }
  // UTF-8 bytes, not UTF-16 units: 100 CJK characters are 300 bytes.
  if (utf8.encode(name).length > NAME_BYTES) return t("file.invalidName");
  if (isGitName(name)) return t("file.reserved");
  return null;
}

/** Folder segments of a destination typed relative to the workspace root. */
export function destinationParts(value: string): string[] {
  const raw = value.trim();
  if (raw === "" || raw === "." || raw === "./") return [];
  return raw.replace(/\\/g, "/").split("/").filter(Boolean);
}

export function validateDestination(t: TFn, value: string): string | null {
  const raw = value.trim();
  if (raw === "" || raw === "." || raw === "./") return null;
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) return t("file.invalidDest");
  if (destinationParts(raw).some((part) => part === ".." || part === "." || isGitName(part))) {
    return t("file.invalidDest");
  }
  return null;
}

/** Map a native file-operation error to the reader's language. */
export function localizedError(t: TFn, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "EMPTY_NAME") return t("file.invalidName");
  if (message.includes("已存在")) return t("file.exists");
  if (message.includes(".git")) return t("file.reserved");
  if (message.includes("根目录")) return t("file.rootProtected");
  if (message.includes("outside")) return t("file.outsideScope");
  if (message.includes("自身")) return t("file.moveIntoSelf");
  if (message.includes("目标文件夹不存在")) return t("file.notFolder");
  // Native name checks ("名称不能为空…", "名称过长", …) the dialog did not catch.
  if (message.startsWith("名称")) return t("file.invalidName");
  return message;
}
