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

**Status: the Windows build has only been compiled, unit-tested, packaged and
UI-tested on CI. Nobody has installed or run it on a real Windows machine yet.**
Treat every release installer as untested until someone does.

What CI checks (`.github/workflows/ci.yml`, job `windows`, on pull requests and
pushes to main):

- `cargo test --lib --locked` and `cargo test -p lume-cli --locked` on
  windows-latest (the clipboard payload formats, the launch-argument parser,
  the `lume` command's argument parsing and PATH editing have unit tests);
- the bundled `lume` command's smoke test against the real user registry
  (`.github/scripts/verify-lume-command.ps1`): `--version`, `--help`, error
  exit codes, and `--add-to-path` / `--path-status` / `--remove-from-path`
  being idempotent;
- the fast e2e suites on a real Windows Chromium (`LUME_E2E_TIER=fast`,
  scripts `e2e-windows`, `smoke`, `md-images`): the custom title bar's window
  controls, PC shortcut labels and the commands that only the macOS menu bar
  used to expose;
- `pnpm tauri build --ci` produces exactly one `*-setup.exe` under
  `src-tauri/target/release/bundle/nsis/` (uploaded as the
  `lume-windows-nsis` artifact for 7 days);
- `.github/scripts/verify-windows-installer.ps1` installs that NSIS package
  silently into a temp folder and checks the installed `Lume.exe` and
  `bin\lume.exe`, the `.md/.txt/.rs/.json/.pdf/.png/.docx` associations in
  `HKCU\Software\Classes`, the `PATH` entry, then runs the app and a second
  `lume <path>` launch (the single-instance hand-off must leave one process),
  and finally uninstalls and checks that files, associations and `PATH` are
  gone again.

Job logs need a GitHub login, so the steps run through
`.github/scripts/annotate.mjs`, which turns compiler errors, test panics and
the output tail into check-run annotations that anyone can read:
`GET https://api.github.com/repos/fencingtoken/lume/check-runs/<job id>/annotations`.

Tests that are Unix-only on purpose (`#[cfg(unix)]`, each with a comment):
the PTY tests that drive `/bin/sh`, the tests that create symlinks (Windows
needs Developer Mode or admin rights for them), and the `/usr/local/bin/lume`
install tests (Unix modes under `/tmp`). The ConPTY terminal with `cmd.exe`
has no test. The clipboard round trip itself is best effort on CI: it passes
when the runner session owns a clipboard and prints the reason it skipped
otherwise.

Configuration: `src-tauri/tauri.windows.conf.json` is merged over
`tauri.conf.json` on Windows only. It selects the `nsis` bundle, swaps
`icon.icns` for `icons/icon.ico`, turns off the native decorations (the
renderer draws the title bar), lists the Windows file associations by
extension, bundles the staged `lume` command (`scripts/build-cli.mjs`) and
wires the NSIS installer hooks. macOS builds read neither file.

### What Windows does now

| Feature | Windows |
| --- | --- |
| System file clipboard | Copy files in File Explorer and paste them into the tree, copy files out of Lume and paste them in File Explorer (CF_HDROP + "copy" drop effect + the paths as text), and paste screenshots as PNG files (CF_DIB or a registered PNG format). Same scope/conflict checks as macOS. A clipboard that cannot be opened reports a localized toast and Lume's own copy/paste keeps working |
| `lume` command | A small Rust binary (`src-tauri/lume-cli`) is installed on `PATH` by the NSIS installer (`bin\lume.exe`). `lume <path>` opens files/folders, `lume` brings the app forward, `--help`/`--version` work. The command palette's install/uninstall actions repair or remove the `PATH` entry |
| File associations / "Open with" | Registered for ~90 extensions (text, source, Markdown, JSON, images, PDF, Office, ZIP, audio/video, notebooks). Double-click (and "Open with") passes the path as an argument; a running Lume opens it through the single-instance plugin. Windows 10/11 "default apps" may still ask once per extension |
| Title bar | The renderer draws its own title bar (decorations off) with minimize / maximize-restore / close at the right, drag region, double-click maximize and a restore glyph for snapped/maximized windows; there is no native menu bar |
| Menu | No native menu bar: every menu command is in the command palette (the palette also gains Undo, Redo, Find, Reopen Closed Tab, Zoom In/Out/Actual Size and Quit on Windows only) |
| Wording | Shortcuts read Ctrl+…, Finder reads File Explorer (资源管理器), Trash reads Recycle Bin (回收站) |
| Terminal | `%COMSPEC%` (cmd.exe) through ConPTY; untested |

### Still different from macOS

- Folder associations: Windows has no "public.folder" equivalent here, so
  double-clicking a folder does not open Lume. Files are associated.
- The window is undecorated, so window resizing by dragging edges and the
  Windows snap layout depend on WebView2/tao chrome. Verified only by CI's
  process checks, not by hand.
- "About Lume" was a native-menu item; with no menu bar there is no About
  dialog on Windows.
- File associations cannot override an existing Windows 10/11 "default app"
  choice (UserChoice hash); unassociated extensions work directly.

### Before calling Windows supported

Install the CI artifact on a real Windows 10/11 machine and check, in order:

1. Installer: SmartScreen warning, install path, Start-menu shortcut,
   `lume --version` in a new terminal (open a new terminal after installing:
   the `PATH` change only reaches new shells), `PATH` contains
   `<install>\bin`.
2. Title bar: drag the window, double-click to maximize/restore, the restore
   glyph while maximized and after snapping to a screen edge, minimize, close
   (with and without unsaved edits), resize from each border, and the
   `Alt+Space` system menu if Windows offers it.
3. Clipboard: copy files in Explorer → paste into the tree (nested folder,
   existing name, folder into itself, `.git` content refused); copy files in
   Lume → paste in Explorer; copy a screenshot → paste into the Markdown
   editor as a PNG; copy text in another app → the explorer paste stays
   disabled.
4. `lume` command: `lume .`, `lume "a file with spaces.md"`, several paths,
   `lume -- -dashed.md`, an unknown option, a missing path, and a second
   `lume <path>` while Lume runs (it must focus the running window and open
   the file there).
5. Associations: double-click `.md`, `.txt`, `.png`, `.pdf`; "Open with"
   Lume; uninstall and check the associations and `PATH` entry are gone.
6. Then go through the install-form checklist in section 2 (open a folder, edit
   and save, Git status/diff/commit, terminal, PDF/Office/ZIP previews,
   external file changes, move to Recycle Bin, quit with unsaved changes).
7. Update this section and the READMEs.
