#!/usr/bin/env bash
set -euo pipefail

# Build a distributable Lume DMG. Without a Developer ID this produces an
# ad-hoc-signed internal-preview image; with one it signs + notarizes.
#
# Usage:
#   bash scripts/release-dmg.sh                 # ad-hoc internal preview
#   bash scripts/release-dmg.sh --notarize      # requires APPLE_* env vars
#   APPLE_SIGNING_IDENTITY="Developer ID Application: ..." bash scripts/release-dmg.sh --notarize

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

NOTARIZE=0
[[ "${1:-}" == "--notarize" ]] && NOTARIZE=1

VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
ARCH="$(uname -m)"
APP="$ROOT/src-tauri/target/release/bundle/macos/Lume.app"
# release/, not dist/: dist/ is Vite's outDir and the next `pnpm build` wipes it.
OUT="$ROOT/release"
DMG="$OUT/Lume-${VERSION}-${ARCH}.dmg"
VOLUME_ICON="$ROOT/src-tauri/icons/icon.icns"

echo "==> gates"
pnpm typecheck
pnpm check:structure
pnpm build

echo "==> build app"
pnpm tauri build --bundles app

# tauri build re-runs `pnpm build` with TAURI_ENV_* set, so the lean-build Vite
# plugin (scripts/vite-plugin-lean-build.ts) drops the browser-mock fixtures
# and KaTeX's woff/ttf fallbacks. Fail if the embedded dist still has them.
if [[ -d dist/demo ]] || compgen -G "dist/assets/KaTeX_*.ttf" >/dev/null || compgen -G "dist/assets/KaTeX_*.woff" >/dev/null; then
  echo "dist/ still ships demo fixtures or KaTeX woff/ttf fonts; see scripts/vite-plugin-lean-build.ts" >&2
  exit 1
fi

echo "==> sign app"
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  codesign --force --deep --options runtime --timestamp \
    --sign "$APPLE_SIGNING_IDENTITY" "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"
else
  echo "    no APPLE_SIGNING_IDENTITY: ad-hoc signing (internal preview only)"
  codesign --force --deep --sign - "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP" || true
fi

echo "==> stage DMG"
mkdir -p "$OUT"
WORK="$(mktemp -d)"
STAGE="$WORK/stage"
MOUNT="$WORK/mnt"
cleanup() {
  [[ -d "$MOUNT" ]] && hdiutil detach "$MOUNT" -quiet 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/Lume.app"
ln -s /Applications "$STAGE/Applications"
cp "$VOLUME_ICON" "$STAGE/.VolumeIcon.icns"

# Build read-write first so the volume root can carry the custom-icon flag,
# then compress. ULMO (LZMA) is noticeably smaller than UDZO/zlib and still
# mounts on every supported macOS version. Slower to create, smaller to download.
RW="$WORK/Lume-rw.dmg"
hdiutil create -volname "Lume" -srcfolder "$STAGE" -ov -format UDRW "$RW" >/dev/null

# SetFile ships with the Xcode Command Line Tools; /usr/bin/SetFile is only a
# shim without them, so resolve it through xcrun.
SETFILE=""
if xcode-select -p >/dev/null 2>&1; then
  SETFILE="$(xcrun --find SetFile 2>/dev/null || true)"
fi
if [[ -n "$SETFILE" && -x "$SETFILE" ]]; then
  mkdir -p "$MOUNT"
  hdiutil attach "$RW" -nobrowse -noautoopen -mountpoint "$MOUNT" >/dev/null
  "$SETFILE" -a C "$MOUNT"
  hdiutil detach "$MOUNT" -quiet
  rmdir "$MOUNT"
else
  echo "    SetFile not found (install Xcode Command Line Tools): volume keeps the generic disk icon"
fi
hdiutil convert "$RW" -format ULMO -ov -o "$DMG" >/dev/null

if [[ "$NOTARIZE" == "1" ]]; then
  echo "==> notarize"
  : "${APPLE_ID:?APPLE_ID required}"
  : "${APPLE_PASSWORD:?APPLE_PASSWORD required}"
  : "${APPLE_TEAM_ID:?APPLE_TEAM_ID required}"
  xcrun notarytool submit "$DMG" \
    --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
    --wait
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
fi

echo "==> verify"
hdiutil verify "$DMG" >/dev/null
# Relative name, so `shasum -a 256 -c` works in the folder the user downloads to.
(cd "$OUT" && shasum -a 256 "$(basename "$DMG")") | tee "$DMG.sha256"
echo
echo "DMG: $DMG"
echo "Install test: open the DMG, drag Lume to Applications, then launch from Finder."
