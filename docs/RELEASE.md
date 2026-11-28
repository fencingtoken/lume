# Build, install and distribute

Lume ships as a macOS `.app` inside a `.dmg`. Development, install testing and
public distribution are three different gates; do not use a dev build to judge
an installer.

## 1. Local development

```bash
pnpm dev          # browser + mock backend, fastest UI loop
pnpm tauri dev    # real WebView + Rust IPC + PTY + file system
```

Use the browser build for layout/motion/copy changes. Use `tauri dev` for IPC,
file operations, Git, PTY, protocol and menu changes. Browser e2e runs against
the shared dev server:

```bash
pnpm test:ui
node tests/e2e/e2e-fileops.mjs
```

## 2. Install-form testing (before sharing)

```bash
pnpm typecheck
pnpm check:structure
cd src-tauri && cargo test && cd ..
pnpm build:app
open src-tauri/target/release/bundle/macos/Lume.app
```

Test the optimized bundle, not the dev binary:

- Copy `Lume.app` to `/Applications`, quit the dev instance first.
- Launch from Finder, not from the build directory.
- Test cold start, restoring a workspace, opening a folder, saving a file,
  Git status/diff, terminal PTY, PDF/DOCX/ZIP previews, external file changes.
- Test a fresh macOS user account (or a clean VM) to catch permissions and
  persisted-state assumptions. App state lives in
  `~/Library/Application Support/com.lume.reader/`.
- Remove the app and that support directory to simulate a first install.

### QA build alongside the real app

```bash
pnpm tauri build --bundles app --config src-tauri/tauri.qa.conf.json
```

`src-tauri/tauri.qa.conf.json` overrides the identifier
(`com.lume.reader.qa`), the product name (`Lume QA.app`) and the icon set
(`src-tauri/icons/qa/`: teal tile, amber "QA" band from 64 px up). It keeps its
own state in `~/Library/Application Support/com.lume.reader.qa/` and can sit
in the Dock next to the release build without being mistaken for it.

### What the release bundle leaves out

`scripts/vite-plugin-lean-build.ts` (wired in `vite.config.ts`) trims the frontend:

- KaTeX fonts: only woff2 is shipped. The plugin strips the woff/ttf entries from
  `katex/dist/katex.min.css`, so Vite never emits those files (dev and build).
- Tauri builds only (`tauri build` sets `TAURI_ENV_PLATFORM` for its
  `beforeBuildCommand`): `public/demo/**` is not copied and `src/mock/index.ts`
  is replaced by a stub. A plain `pnpm build`/`pnpm dev` keeps both for the
  browser mock and e2e. The build fails if code under `src/` (other than the
  `!isTauri` branch of `fileUrl` in `src/lib/ipc.ts`) references `/demo/`.
  `release-dmg.sh` re-checks `dist/` after `tauri build`.

`[profile.release]` stays at `opt-level = "s"`. Measured on 2026-11-26 (M-series,
median of 9 runs × 3 rounds), `"z"` shrank `__text` by about 630 KB but made the Go/Python
declaration scanners about 2.3× slower (Go: 650 → 1500 ms over 3000 GOROOT
files; Python: 405 → 1000 ms over 1500 stdlib files); search, ZIP listing and
file reads moved by 0–15 %.

## 3. DMG for other people to try

```bash
bash scripts/release-dmg.sh
```

The script builds the release `.app`, signs it ad-hoc when no Developer ID is
configured, creates `release/Lume-<version>-<arch>.dmg` with an `Applications`
shortcut and the Lume volume icon, verifies the image and prints its SHA-256.
The DMG goes to `release/` (git-ignored) because `dist/` is Vite's output
directory and the next `pnpm build` empties it. The volume icon needs
`SetFile` from the Xcode Command Line Tools; without them the script says so
and the volume keeps the generic disk icon. The DMG has no Finder background
or window layout yet.

An ad-hoc DMG is fine for internal trials but **not** a public release:

- Gatekeeper shows “unidentified developer”; the tester must right-click
  **Open**, or clear quarantine explicitly:
  `xattr -dr com.apple.quarantine /Applications/Lume.app`
- It is not notarized, so `spctl` rejects it.
- It is arm64-only. Intel Macs are not supported; a universal app would need
  `rustup target add x86_64-apple-darwin` and
  `pnpm tauri build --target universal-apple-darwin --bundles app`.

### GitHub release

Pushing a tag `v<version>` (matching `tauri.conf.json`) runs
`.github/workflows/release.yml`: it builds the ad-hoc DMG with this script on a
macOS runner and publishes a GitHub Release with the DMG, its `.sha256` and the
notes in `.github/release-notes.md`.

### Proper signed distribution

Requires an Apple Developer Program account and a **Developer ID Application**
certificate:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export APPLE_ID="you@example.com"
export APPLE_PASSWORD="app-specific-password"
export APPLE_TEAM_ID="TEAMID"
bash scripts/release-dmg.sh --notarize
```

The script signs with hardened runtime, submits the DMG with `notarytool`,
waits, and staples the ticket. Verify with:

```bash
codesign --verify --deep --strict --verbose=2 Lume.app
spctl -a -vv Lume.app        # accepted, source=Notarized Developer ID
xcrun stapler validate Lume.dmg
hdiutil verify Lume.dmg
```

Until a Developer ID is available, label distributed builds as **unsigned
internal preview** and include the right-click / quarantine instructions.
