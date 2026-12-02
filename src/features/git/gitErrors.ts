import type { TKey } from "@/i18n";

/**
 * Rust git writes reject with "CODE: English detail" (src-tauri/src/git/write.rs).
 * Known codes map to localized copy; anything else (an error raised before the
 * git module, an unexpected failure) keeps its detail behind a localized prefix.
 */
const CODE_KEYS: Record<string, TKey> = {
  GIT_PATH: "git.err.path",
  GIT_TOO_MANY: "git.err.tooMany",
  GIT_STATUS: "git.err.status",
  GIT_INDEX: "git.err.index",
  GIT_MISSING: "git.err.missing",
  GIT_DISCARD: "git.err.discard",
  GIT_TRASH: "git.err.trash",
  GIT_MESSAGE_EMPTY: "git.commitEmpty",
  GIT_MESSAGE_LONG: "git.err.messageLong",
  GIT_CONFLICTS: "git.err.conflicts",
  GIT_NOTHING_STAGED: "git.commitNoStaged",
  GIT_IDENTITY: "git.err.identity",
  GIT_COMMIT: "git.err.commit",
  GIT_REPO: "git.err.repo",
  GIT_REV: "git.err.rev",
  GIT_NO_BASE: "git.range.noBase",
  GIT_RANGE: "git.err.range",
  GIT_HUNK: "git.hunk.failed",
  GIT_HUNK_STALE: "git.hunk.stale",
  GIT_HOOK: "git.err.hook",
  GIT_AMEND: "git.err.amend",
  GIT_AMEND_PUBLISHED: "git.err.amendPublished",
  GIT_SYNC: "git.err.sync",
  GIT_SYNC_AUTH: "git.err.syncAuth",
  GIT_SYNC_NO_UPSTREAM: "git.err.syncNoUpstream",
  GIT_SYNC_DIVERGED: "git.err.syncDiverged",
  GIT_SYNC_DIRTY: "git.err.syncDirty",
};

/**
 * Codes whose detail is the message: a refusing hook prints why (the lint
 * error, the commitlint rule), and that text is the only useful part.
 */
const DETAIL_CODES = new Set(["GIT_HOOK"]);

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

/** The stable code of a git write error, or null for an uncoded one. */
export function gitErrorCode(error: unknown): string | null {
  const match = /^(GIT_[A-Z_]+):/.exec(rawMessage(error));
  return match ? match[1] : null;
}

export function gitErrorText(error: unknown, t: (key: TKey) => string): string {
  const code = gitErrorCode(error);
  const key = code ? CODE_KEYS[code] : undefined;
  const detail = rawMessage(error).replace(/^GIT_[A-Z_]+:\s*/, "");
  if (key) return code && DETAIL_CODES.has(code) && detail ? t(key) + " · " + detail : t(key);
  return t("git.writeError") + " · " + detail;
}
