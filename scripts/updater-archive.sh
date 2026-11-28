#!/usr/bin/env bash
set -euo pipefail

# Build the macOS updater archive from the FINAL app bundle and sign it for
# tauri-plugin-updater. Run after scripts/release-dmg.sh: that script ad-hoc
# (or Developer ID) codesigns Lume.app in place after `tauri build`, so an
# archive made by `tauri build` itself (bundle.createUpdaterArtifacts) would
# hold the app as it was before codesign. This archive is made from the same
# bundle the DMG copied.
#
# Requires TAURI_SIGNING_PRIVATE_KEY (the key file's content) and
# TAURI_SIGNING_PRIVATE_KEY_PASSWORD; fails when either is missing, so a
# release cannot ship without an update signature.
#
# Output: release/Lume-<version>-<arch>.app.tar.gz and its .sig

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY is not set: the release would ship without an updater signature" >&2
  exit 1
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+set}" || -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD}" ]]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY_PASSWORD is not set" >&2
  exit 1
fi

VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
ARCH="$(uname -m)"
APP="$ROOT/src-tauri/target/release/bundle/macos/Lume.app"
OUT="$ROOT/release"
ARCHIVE="$OUT/Lume-${VERSION}-${ARCH}.app.tar.gz"

[[ -d "$APP" ]] || { echo "missing $APP: run scripts/release-dmg.sh first" >&2; exit 1; }
codesign --verify --deep --strict "$APP"
mkdir -p "$OUT"

echo "==> updater archive"
# Top-level entry Lume.app/ (the updater strips the first path component).
# No AppleDouble files or extended attributes: only the bundle as signed.
rm -f "$ARCHIVE" "$ARCHIVE.sig"
COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -czf "$ARCHIVE" -C "$(dirname "$APP")" "$(basename "$APP")"

echo "==> check the archive holds the signed bundle"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
tar -xzf "$ARCHIVE" -C "$WORK"
codesign --verify --deep --strict "$WORK/Lume.app"
cdhash() { codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=//p'; }
if [[ "$(cdhash "$APP")" != "$(cdhash "$WORK/Lume.app")" ]]; then
  echo "archive app differs from the signed app" >&2
  exit 1
fi

echo "==> sign"
# The key arrives as a string in the environment; --app-version binds the
# signature to this release like `tauri build` does.
pnpm exec tauri signer sign --app-version "$VERSION" "$ARCHIVE" >/dev/null
[[ -s "$ARCHIVE.sig" ]] || { echo "no signature written" >&2; exit 1; }
echo "Updater archive: $ARCHIVE"
