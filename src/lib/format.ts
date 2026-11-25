import type { Language } from "@/types";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return bytes + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  // Promote at the rounding boundary: 1023.6 KB must read "1.0 MB", not "1024 KB".
  while (value >= 1023.5 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return value >= 10 ? Math.round(value) + " " + units[unit] : value.toFixed(1) + " " + units[unit];
}

export function formatTime(timestamp: number, lang: Language): string {
  const date = new Date(timestamp);
  const now = Date.now();
  const diff = now - timestamp;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return lang === "zh" ? "刚刚" : "just now";
  if (diff < hour) {
    const n = Math.floor(diff / minute);
    return lang === "zh" ? n + " 分钟前" : n + " min ago";
  }
  if (diff < day) {
    const n = Math.floor(diff / hour);
    return lang === "zh" ? n + " 小时前" : n + " h ago";
  }
  if (diff < 7 * day) {
    const n = Math.floor(diff / day);
    return lang === "zh" ? n + " 天前" : n + " d ago";
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + d;
}

export function formatDateTime(timestamp: number, lang: Language): string {
  const date = new Date(timestamp);
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  return date.toLocaleString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function readingTime(wordCount: number, lang: Language): string {
  const perMinute = lang === "zh" ? 400 : 220;
  const minutes = Math.max(1, Math.round(wordCount / perMinute));
  return lang === "zh" ? "约 " + minutes + " 分钟" : minutes + " min read";
}

export function countWords(text: string): number {
  const latin = text.match(/[A-Za-z0-9_]+/g)?.length ?? 0;
  const cjk = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  return latin + cjk;
}
