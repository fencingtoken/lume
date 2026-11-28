#!/usr/bin/env bash
set -euo pipefail

# Sign one updater package (macOS .app.tar.gz, Windows NSIS setup.exe) for
# tauri-plugin-updater: writes <file>.sig, bound to <version>.
#
#   bash scripts/updater-sign.sh <file> <version>
#
# Requires TAURI_SIGNING_PRIVATE_KEY (the key file's content) and
# TAURI_SIGNING_PRIVATE_KEY_PASSWORD; fails when either is missing, so a
# release cannot ship a package installed copies would refuse.

FILE="${1:?usage: updater-sign.sh <file> <version>}"
VERSION="${2:?usage: updater-sign.sh <file> <version>}"

if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY is not set: the release would ship without an updater signature" >&2
  exit 1
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" ]]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY_PASSWORD is not set" >&2
  exit 1
fi
[[ -f "$FILE" ]] || { echo "::error::no such file: $FILE" >&2; exit 1; }

rm -f "$FILE.sig"
# --app-version binds the signature to this release, like `tauri build` does.
pnpm exec tauri signer sign --app-version "$VERSION" "$FILE" >/dev/null
[[ -s "$FILE.sig" ]] || { echo "::error::no signature written for $FILE" >&2; exit 1; }
echo "Signed: $FILE.sig"
