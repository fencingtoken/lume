# Go navigation accuracy benchmark

Measures how often Lume's Go navigation (definition, hover, implementation
and references) lands where a real type checker says it should. It scores
the native Go front end (`src-tauri/src/lang/go/{syntax,types,xref}`); the
TypeScript resolver it replaced is kept only as the baseline below.

## gopls is an offline oracle only

Ground truth comes from gopls, run **once, by hand, on a developer
machine** by `scripts/dev/go-eval/gen-truth.mjs`. The result is committed
as JSON. Nothing else uses gopls or the go command: not the app, not unit
tests, not `cargo test`, not CI, and not the benchmark runner. The runner
and `go_nav_cli` only read the committed JSON and source files on disk
(they set GOROOT and GOMODCACHE explicitly so the native code never probes
`go env`). Lume never ships, calls or requires gopls.

## Layout

| Path | What |
|---|---|
| `tests/go-eval/corpora.json` | Public corpus definition (GOROOT packages) |
| `tests/go-eval/goroot.truth.json` | Committed truth for the public corpus, one site per line |
| `tests/go-eval/private/` | Gitignored: private corpora config and truth |
| `scripts/dev/go-eval/sitegen/` | Go program (go/packages + go/types) that samples and classifies sites. Dev-only |
| `scripts/dev/go-eval/gen-truth.mjs` | Offline generator: sitegen, then gopls over LSP stdio |
| `scripts/dev/go-eval/run.mjs` | Benchmark runner (no go, no gopls) |
| `scripts/dev/go-eval/adapters.mjs` | Implementations under test |
| `scripts/dev/go-eval/score.mjs` | Scoring and tables |
| `src-tauri/examples/go_nav_cli/` | JSON-lines CLI over the app's native Go commands (not in the bundle) |

## Corpora and sites

- **Public** (committed): GOROOT go1.23.0 `net/http, encoding/json, go/ast,
  sync, context, slices, maps, io, bufio`, 24 sites per category, 560 sites.
- **Private** (`tests/go-eval/private/corpora.json`, never committed): eino,
  asynq, cloud-agent, Muster, 12 per category (about 250-290 sites each after
  dropping sites gopls could not answer). asynq needs go >= 1.24, so its
  truth uses the go1.25.0 toolchain module already in GOMODCACHE.

sitegen classifies every identifier with go/types, then samples per
category with a fixed seed, at most one site per target object:
`local, param, receiver, field, field-promoted, method-value,
method-pointer, method-promoted, package-member, imported-member,
package-qualifier, type, composite-key, method-chain, generic-call,
generic-method, typeswitch-binding, closure-call, func-field-call, element,
interface-method-call, builtin` (definition + hover), `impl-interface`
(interface type or method declaration, expects concrete implementations),
`impl-concrete` (concrete type or method, expects interfaces) and
`references` (unexported or local objects, so results stay package-sized).

Each site stores the file as `${CORPUS}/...`, `${GOROOT}/...` or
`${GOMODCACHE}/...`, the 1-based line, the UTF-16 column, byte and UTF-16
offsets, the go/types object string, the go/types definition (diagnostic
only) and gopls' answers: `definition`, `implementation`, `references`
(including the declaration) and the hover signature.

## Running the benchmark (no go, no gopls)

```sh
cargo build --release --example go_nav_cli --manifest-path src-tauri/Cargo.toml
node scripts/dev/go-eval/run.mjs                      # every corpus with truth on disk
node scripts/dev/go-eval/run.mjs --public             # committed corpus only
node scripts/dev/go-eval/run.mjs --corpus eino --category element,method-promoted
node scripts/dev/go-eval/run.mjs --goroot-default     # toolchain selection from go.mod
node scripts/dev/go-eval/run.mjs --app-env            # go env from files, like the app
```

The runner uses the newer of the release and debug `go_nav_cli` builds
(`--cli PATH` to pick one).

The runner prints Markdown tables (definition by corpus and by category,
hover, implementation, references) and writes per-site rows to
`/tmp/go-eval/results/<adapter>.rows.json` (`--out` to change). GOROOT and
GOMODCACHE are guessed from the truth's go version (`~/.goenv/versions/1.23.0`,
`~/go/1.23.0/pkg/mod`, `/usr/local/go`, ...); set `LUME_EVAL_GOROOT` /
`LUME_EVAL_GOMODCACHE` (or GOROOT / GOMODCACHE) otherwise. A site whose
identifier is no longer at its recorded offset is skipped as stale.

### Go env passed to the CLI

- default: GOROOT, GOMODCACHE and GOPATH as above. A corpus with a
  `toolchain` in its config (asynq) gets that toolchain module from
  GOMODCACHE as GOROOT, so std sites match its truth directly.
- `--goroot-default`: the default GOROOT (the go on PATH) instead of the
  corpus toolchain. modules.rs must then select the toolchain from go.mod
  (`go`/`toolchain` directives) itself; a regression shows up as asynq
  builtin and std misses.
- `--app-env`: no go env at all. The CLI resolves GOROOT, GOPATH and
  GOMODCACHE from files like an app started from the Dock
  (`types::file_only_env`: go env file, goenv's version file and
  `~/go/<version>` GOPATH, install directories). Truth paths still map
  with the runner's env.

### Scoring

- **definition**: exact = the first location is on a truth line (same file
  and line) and is not flagged approximate; approx = a truth line is among
  the results, or the first is right but flagged approximate; wrong = results
  but none right; miss = no result. Column agreement is reported separately.
- **hover**: exact = the signature equals gopls' first hover line in a loose
  normal form (no leading keyword, comments, package qualifiers, const
  values, struct/interface bodies; grouped parameters expanded); approx = a
  different signature; miss = no hover.
- **implementation / references**: sets of file:line, ignoring _test.go
  files and the query site itself. exact = equal sets; approx = precision and
  recall both >= 0.5; wrong = another non-empty answer; miss = empty.
- **unsupported**: the adapter has no such query; not counted in the rates.
- Timing: wall time per query in the harness, including CLI round trips.
  The TS adapter keeps one resolver per file (as the app does per viewer),
  so hover after definition is mostly cache hits.

### Adapters

`--adapter native` (the only adapter; default mapping `definition=go_definition,hover=go_hover,implementation=go_implementations,references=go_references`; override with `--native`)
calls native commands by name (registered by go-xref; handlers in `src-tauri/src/lang/go/xref/cli.rs`). To plug in a new command, add one line to
`COMMANDS` in `src-tauri/examples/go_nav_cli/main.rs`. The CLI compiles
`src-tauri/src/lang/go/mod.rs` and `src-tauri/src/blocking.rs` into the example via
`#[path]`, so anything public in lang/go is callable; code under lang/go
that reaches other crate modules (`crate::files`, ...) must be added there too.
The native adapter sends `{ workspacePath, filePath, offsetUtf16 (also sent as utf16Offset), line, column }`
and accepts a location array `[{ path, line, column }]`, `{ locations, approximate }`,
or for hover an object with `signature`. Locations may be 1-based `{ path, line, column }` or go-xref's raw GoLocation with a 0-based `start: { line, column, columnUtf16 }`; `node --test tests/go-eval/*.test.mjs` pins this mapping with a faked CLI. Commands missing from the CLI count as
unsupported.

## Regenerating truth (developer machine only)

```sh
node scripts/dev/go-eval/gen-truth.mjs --corpus goroot          # public, committed
node scripts/dev/go-eval/gen-truth.mjs --corpus eino,asynq      # private, gitignored
```

Needs gopls (`GOPLS` or `--gopls`, default `~/go/1.23.0/bin/gopls`; the script
exits with an error when it is missing), the corpus' go command
(`$GOROOT/bin/go`, or `GO_EVAL_GO`; the goenv shim is avoided because it can hang)
and the go1.25.0 toolchain module in GOMODCACHE to build sitegen (x/tools
v0.45 needs it). Everything runs with `GOPROXY=off`: nothing is downloaded,
corpus repositories are only read. Scratch files go to `/tmp/go-eval/`.
Sampling is deterministic for a given corpus state and seed; regenerate after
changing GOROOT version or when many sites turn stale.

## Results (2026-11-26)

TS resolver (removed) vs native (`go_nav_cli` release build). Exact / hit
in percent; public corpus details in
[native.goroot.md](../tests/go-eval/baseline/native.goroot.md) and
[ts-resolver.goroot.md](../tests/go-eval/baseline/ts-resolver.goroot.md).

| corpus | definition TS | definition native | hover native | n (def) |
|---|---:|---:|---:|---:|
| goroot | 97.7 / 99.6 | 100 / 100 | 100 | 488 |
| eino | 97.6 / 99.2 | 100 / 100 | 99.6 | 253 |
| asynq | 94.9 / 96.7 | 100 / 100 | 95.3 | 215 |
| cloud-agent | 96.9 / 98.7 | 100 / 100 | 96.5 | 229 |
| Muster | 96.6 / 97.4 | 100 / 100 | 99.6 | 235 |
| overall | 97.0 / 98.6 | 100 / 100 (1420/1420) | | 1420 |

Native implementation: impl-concrete 63/63, impl-interface 64/65 exact
(the other approx). References: 72/72 exact. The TS resolver answered
neither, and its hover agreed 81-90%. Definition stays 1420/1420 with
`--goroot-default` and `--app-env` on this machine (asynq picks the
go1.25.0 toolchain module from go.mod). Weakest TS categories were element
68.1 / 87.5, method-promoted 86.4 / 90.9, interface-method-call 93.1 /
94.4 and typeswitch-binding 93.1 / 97.2; native is 100 in every category.
