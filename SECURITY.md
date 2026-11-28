# Security policy

## Supported versions

Lume is pre-1.0. Only the latest commit on `main` and the latest release receive fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability** (GitHub private vulnerability reporting). Include:

- what an attacker can do, and under which conditions;
- steps or a minimal workspace that reproduces it;
- the Lume version (or commit) and macOS version.

You should get a first reply within 7 days. Once a fix is available, the advisory is
published with credit to the reporter unless you ask otherwise.

## Scope

Lume reads untrusted repositories, so these areas matter most:

- the `lume://` protocol and its workspace scope checks (`src-tauri/src/files/protocol.rs`,
  `src-tauri/src/git/blob.rs`);
- file and Git write commands, which must stay inside registered workspaces;
- rendering of Markdown, HTML previews, SVG, Notebooks and Office documents (sanitising,
  sandboxing, CSP);
- the built-in terminal.

See [docs/EDITING.md](docs/EDITING.md), [docs/GIT.md](docs/GIT.md) and [docs/FILES.md](docs/FILES.md)
for the intended safety rules.
