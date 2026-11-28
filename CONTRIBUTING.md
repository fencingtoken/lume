# Contributing to Lume

Thanks for your interest. Lume is a macOS reader and light review tool for code, docs and
Git changes. Bug reports, fixes and focused improvements are welcome.

## Before you start

- For anything beyond a small fix, open an issue first so we can agree on scope.
  Lume deliberately stays a *reader*: features that turn it into a full IDE are likely
  to be declined.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.
- By contributing you agree that your contribution is licensed under the
  [Apache License 2.0](LICENSE), and you follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Requirements: macOS 11+, Node.js 24, pnpm (version pinned in `package.json`), Rust
(toolchain pinned in `rust-toolchain.toml`) and Xcode Command Line Tools.

```bash
pnpm install
pnpm dev          # browser + mock backend, fastest UI loop
pnpm tauri dev    # real Tauri window
```

More detail: [docs/DEV.md](docs/DEV.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Checks

Run these before opening a pull request; CI runs the same set:

```bash
pnpm -s exec tsc --noEmit
pnpm -s run check:structure      # module boundaries and motion tokens
pnpm run test:unit
cd src-tauri && cargo test --lib
```

End-to-end tests use Playwright against the browser mock. Run the suites related to your
change with the fast tier, for example:

```bash
LUME_E2E_TIER=fast node tests/e2e/run-all.mjs e2e-git-read --grep commit-tree
```

A bare `node tests/e2e/run-all.mjs` runs the full tier (several minutes). Tiers and
helpers are described in [tests/e2e/README.md](tests/e2e/README.md).

## Conventions

- Follow the existing structure: `ui/` and `lib/` never import from `features/`;
  `check:structure` enforces this.
- Animation durations and curves come from the `--motion-*` tokens only.
- New IPC commands need a mock in `src/mock/` and a sample in the contract tests
  (`src-tauri/src/*/contract.rs`); regenerate the snapshot with
  `LUME_UPDATE_IPC_SHAPES=1 cargo test ipc_contract`.
- User-facing text goes through `src/i18n/` in both `en` and `zh`.
- Wait for definite state in e2e tests (`until()`, `quiet()`, …); no fixed sleeps.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`,
  summary in the imperative and at most 72 characters, details in the body.
  Types in use: `feat`, `fix`, `perf`, `refactor`, `style`, `test`, `docs`, `build`, `ci`, `chore`.
- Keep a pull request to one topic and describe what you tested.
