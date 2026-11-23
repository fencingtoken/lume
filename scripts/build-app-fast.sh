#!/usr/bin/env bash
# Release app build with optional sccache acceleration.
#
# sccache caches rustc outputs across cargo cleans / profile switches / CI runs.
# It does NOT remove the final link step (Tauri + WebKit frameworks), so an
# incremental rebuild is still dominated by linking. If sccache is not installed
# this script behaves exactly like "pnpm tauri build --bundles app".
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -z "${RUSTC_WRAPPER:-}" ]] && command -v sccache >/dev/null 2>&1; then
  export RUSTC_WRAPPER="$(command -v sccache)"
  export SCCACHE_DIR="${SCCACHE_DIR:-$ROOT/src-tauri/target/sccache}"
  echo "rust build: sccache enabled ($(sccache --version | head -1))"
else
  echo "rust build: sccache not enabled; using normal cargo"
fi

exec pnpm tauri build --bundles app "$@"
