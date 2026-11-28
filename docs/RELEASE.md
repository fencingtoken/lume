# Build, install and distribute

Lume ships as a macOS `.app` inside a `.dmg`, plus an untested Windows NSIS
installer (see [Windows](#windows)). Development, install testing and public
distribution are three different gates; do not use a dev build to judge an
installer.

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
`.github/workflows/release.yml`:

1. `macos` builds the ad-hoc DMG with this script on a macOS runner;
2. `windows` builds the NSIS installer on windows-latest and names it
   `Lume-<version>-x64-setup.exe` with a `.sha256` beside it;
3. `publish` runs after both, downloads their artifacts, writes the updater
   manifest `latest.json` and creates the GitHub Release with the DMG, the
   installer, their checksums, the updater packages' `.sig` files and
   `latest.json`, with the notes in `.github/release-notes.md` (see
   [In-app updates](#in-app-updates)).

Only `publish` creates the release, so the two builds never race to create it,
and a failed build publishes nothing. Re-running a failed workflow is safe as
long as no release for the tag exists yet; delete a half-made one first.

### In-app updates

Lume checks
`https://github.com/fencingtoken/lume/releases/latest/download/latest.json`
(`plugins.updater` in `src-tauri/tauri.conf.json`) and installs an update
only after the user clicks **Update and restart** in the status bar. Every
update package carries a minisign signature made with the updater key; the
public half is `plugins.updater.pubkey`, so a package signed with any other
key is refused ("signature did not verify").

Keys and secrets:

- The key pair was made once with
  `pnpm tauri signer generate --ci -w ~/.tauri/lume-updater.key -p <password>`.
  The private key and its password stay outside the repository; losing them
  means existing installs can no longer be updated.
- GitHub environment `release` (deployable from `v*` tags only) holds
  `TAURI_SIGNING_PRIVATE_KEY` (the content of the `.key` file) and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The release jobs declare
  `environment: release`; the secrets are passed to the signing step only.

Order in `release.yml`, and why:

1. `scripts/release-dmg.sh`: `tauri build --bundles app`, then `codesign`
   (ad-hoc or Developer ID) on `Lume.app` in place, then the DMG from that
   bundle. `bundle.createUpdaterArtifacts` stays off: the archive `tauri
   build` would make holds the bundle before this codesign, and with it on
   every local `tauri build` fails without the private key.
2. `macos`, step "Sign the updater archive": `scripts/updater-archive.sh`
   tars the signed `Lume.app` into `release/Lume-<version>-<arch>.app.tar.gz`,
   extracts it again and checks that `codesign --verify` passes and the
   CDHash equals the app's, then signs it with `scripts/updater-sign.sh`
   (`pnpm exec tauri signer sign --app-version <version>`, `.sig` next to it).
3. `windows`, step "Sign the updater installer": the NSIS installer is the
   Windows update package. `scripts/updater-sign.sh` signs the renamed
   `Lume-<version>-x64-setup.exe` (the signature covers the bytes, so the
   rename does not matter). No `createUpdaterArtifacts` here either.
4. `publish`: `scripts/updater-manifest.mjs` writes `release/latest.json`
   (version, notes from GitHub's generated "What's Changed", `pub_date`,
   `platforms.darwin-aarch64` and `platforms.windows-x86_64` with
   `{signature,url}`). It fails when either platform has no signed package
   or a package's version differs from the tag. `gh release create` then
   uploads everything in one go.

Both signing steps are the only steps that get the secrets, and
`updater-sign.sh` exits with an error when either is missing: the job fails,
`publish` never runs, and no release ships that installed copies cannot
update to.

On Windows the install runs the installer (the plugin's default passive mode),
which closes Lume, so the app installs only after the restart click.

The app refuses to install from a read-only location (the mounted DMG, or a
quarantined copy macOS runs from AppTranslocation) and asks the user to move
Lume to Applications first. With a Developer ID, staple the app before step 2
(`xcrun stapler staple Lume.app` after notarizing it) so the updated bundle
opens offline too.

Testing an update locally (nothing of this is committed):

1. Build the "new" version normally (0.1.0) and run steps 2–3 with the key from
   `~/.tauri` exported, a `--repo`/URL pointing at a local server, e.g.
   `python3 -m http.server -d release 8765`, and rewrite the `url` fields of
   `latest.json` to `http://127.0.0.1:8765/...`.
2. Set `version` to `0.0.9`, point `plugins.updater.endpoints` at
   `http://127.0.0.1:8765/latest.json`, add
   `"dangerousInsecureTransportProtocol": true`, build with
   `pnpm build:qa`, copy the QA app to `/tmp` and open it from there.
3. The status bar offers 0.1.0; Update and restart, then Restart to finish
   update. Revert the config afterwards.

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

## Windows

**Status: the Windows build has only been compiled and packaged on CI. Nobody
has installed or run it on a real Windows machine yet.** Treat every release
installer as untested until someone does.

What CI checks (`.github/workflows/ci.yml`, job `windows`, on pull requests and
pushes to main):

- `cargo test --lib --locked` on windows-latest;
- `pnpm tauri build --ci` produces exactly one `*-setup.exe` under
  `src-tauri/target/release/bundle/nsis/` (uploaded as the
  `lume-windows-nsis` artifact for 7 days).

Job logs need a GitHub login, so the steps run through
`.github/scripts/annotate.mjs`, which turns compiler errors, test panics and
the output tail into check-run annotations that anyone can read:
`GET https://api.github.com/repos/fencingtoken/lume/check-runs/<job id>/annotations`.

Tests that are Unix-only on purpose (`#[cfg(unix)]`, each with a comment):
the PTY tests that drive `/bin/sh`, the tests that create symlinks (Windows
needs Developer Mode or admin rights for them), and the `lume` command tests
(Unix modes under `/tmp`). The ConPTY terminal with `cmd.exe` has no test.

Configuration: `src-tauri/tauri.windows.conf.json` is merged over
`tauri.conf.json` on Windows only. It selects the `nsis` bundle, swaps
`icon.icns` for `icons/icon.ico` (made by `scripts/assets/make-app-icon.py`)
and drops the macOS-only resources (`zh-Hans.lproj`, `bin/lume`) and the file
associations. macOS builds read neither file.

What is missing or different on Windows:

| Feature | Windows |
| --- | --- |
| System file clipboard (paste files or a screenshot copied in File Explorer, copy files out to File Explorer) | Not implemented: the clipboard commands report "nothing on the system clipboard"; Lume's own copy/paste and drag-and-drop import still work |
| `lume` shell command | Not offered: the menu has no items for it; the command palette entry says it is macOS-only |
| File associations / "Open with" | Not registered; Lume does not read files passed on the command line yet |
| Title bar | The standard Windows title bar and a menu bar under it (the overlay title bar is macOS-only) |
| Menu | No Services, Hide, Bring All to Front or full-screen items; Back/Forward are Alt+Left/Right because Ctrl+- is Zoom Out |
| Wording | Shortcuts read Ctrl+…, Finder reads File Explorer (资源管理器), Trash reads Recycle Bin (回收站) |
| Terminal | `%COMSPEC%` (cmd.exe) through ConPTY; untested |

### Unsigned installer

No code-signing certificate is configured, so Windows SmartScreen shows
"Windows protected your PC" (“Windows 已保护你的电脑”) on first run. Click
**More info** → **Run anyway** (“更多信息”→“仍要运行”). Check the download first:

```powershell
Get-FileHash .\Lume-<version>-x64-setup.exe -Algorithm SHA256
# compare with the first field of Lume-<version>-x64-setup.exe.sha256
```

The installer needs the WebView2 runtime; Tauri's default NSIS setup
downloads it when it is missing (needs a network connection).

### Before calling Windows supported

Install the CI artifact on a real Windows 10/11 machine and go through the
install-form checklist in section 2 (open a folder, edit and save, Git
status/diff/commit, terminal, PDF/Office/ZIP previews, external file changes,
move to Recycle Bin, quit with unsaved changes), then update this section and
the READMEs.
