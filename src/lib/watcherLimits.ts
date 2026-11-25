/**
 * Most workspace-relative paths the native watcher sends in one batch
 * (MAX_PATHS in src-tauri/src/file_watcher.rs; keep the two equal). A batch of
 * this length may have been cut, so consumers treat it as "anything below the
 * root may have changed".
 */
export const WATCH_PATH_CAP = 200;
