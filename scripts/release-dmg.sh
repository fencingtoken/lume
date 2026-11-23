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
DIST="$ROOT/dist"
DMG="$DIST/Lume-${VERSION}-${ARCH}.dmg"

echo "==> gates"
pnpm typecheck
pnpm check:structure
pnpm build

echo "==> build app"
pnpm tauri build --bundles app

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
mkdir -p "$DIST"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP" "$STAGE/Lume.app"
ln -s /Applications "$STAGE/Applications"
# ULMO (LZMA) is noticeably smaller than UDZO/zlib and still mounts on
# every supported macOS version. Slower to create, smaller to download.
hdiutil create -volname "Lume" -srcfolder "$STAGE" -ov -format ULMO "$DMG" >/dev/null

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
shasum -a 256 "$DMG" | tee "$DMG.sha256"
echo
echo "DMG: $DMG"
echo "Install test: open the DMG, drag Lume to Applications, then launch from Finder."
