# Development & build performance

## Daily loop

| Goal | Command | Typical cost |
| --- | --- | --- |
| UI iteration (browser mock) | `pnpm dev` | Vite HMR, <100 ms |
| Real Tauri window with HMR | `pnpm tauri dev` | first Rust build, then fast |
| TypeScript only | `pnpm typecheck` | seconds |
| Rust type check | `cd src-tauri && cargo check` | incremental, seconds |
| Test UI shell | `pnpm build:app` (debug bundle) | ~50 s |
| Ship | `pnpm build:app:fast` | ~1–2 min release + link |

Use **debug** builds while reviewing UI. Release builds compile with `lto = true`, `codegen-units = 1`, `opt-level = "s"` — intentionally slow to link, small to ship.

## sccache

`sccache` is installed on this machine. `pnpm build:app:fast` sets `RUSTC_WRAPPER=sccache` and a local `SCCACHE_DIR` only when the binary exists, so other machines still build normally.

What it helps:
- after `cargo clean`, switching target/profile, or CI runs — dependency crates are reused from cache
- repeated builds of unchanged dependency graphs

What it does **not** fix:
- the final Tauri/AppKit link step (still the dominant cost of an incremental release build)
- frontend bundling (Vite, seconds)

Check the cache:

```bash
sccache --show-stats
```

If builds still feel slow, add a faster linker (e.g. `brew install llvm`, then use `ld64.lld` via `RUSTFLAGS`), but that is machine-specific and not required. Avoid `cargo clean`; the target directory is the cache.

## Notes

- `pnpm tauri build --debug --bundles app` produces a debug `.app` for UI review.
- `cargo test` and `cargo check --all-targets` are the fast Rust feedback loop.
- Metro/WebKit startup and the signed build/notarization step are outside the Rust compile time.
