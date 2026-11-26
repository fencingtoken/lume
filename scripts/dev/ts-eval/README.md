# TypeScript navigation benchmark

Measures how often Lume's native TS/JS navigation (src-tauri/src/lang/ts)
lands where the TypeScript language service says it should.

tsc is an offline oracle only. scripts/dev/ts-eval/gen-cases.mjs runs the
TypeScript 7 language server already installed in this repo
(node_modules/.bin/tsc --lsp --stdio) by hand on a developer machine and
commits the answers. Nothing else runs tsc or node tooling: not the app,
not unit tests, not cargo test and not the runner below.

| Path | What |
|---|---|
| tests/ts-eval/cases.json | Committed truth, seed 7, 30 sites per category (used while tuning) |
| tests/ts-eval/holdout.json | Committed truth, seed 23, 40 sites per category (not used for tuning) |
| scripts/dev/ts-eval/gen-cases.mjs | Offline generator: samples src/**/*.ts(x), asks tsc --lsp |
| src-tauri/src/lang/ts/eval.rs | Runner (ignored cargo test, reads only JSON and sources) |

Categories: local, param, import-named, import-default, import-namespace,
reexport-chain, path-alias (@/...), package-dts (node_modules .d.ts),
this-member, typed-member (receiver typed by annotation, new, import, class
or enum), jsx-component, type-position. This repo has no namespace imports
and only three default imports, so those rows are small or empty.

    node scripts/dev/ts-eval/gen-cases.mjs --per 30 --seed 7
    node scripts/dev/ts-eval/gen-cases.mjs --per 40 --seed 23 --out tests/ts-eval/holdout.json
    cargo test --manifest-path src-tauri/Cargo.toml --lib lang::ts::eval::ts_eval -- --ignored --nocapture

Scoring: exact = the first location is on a truth line and not flagged
approximate; hit = any location is on a truth line; hover = the first line
of our declared signature equals tsc's quick info (after dropping "(alias) ").
tsc shows inferred types, so hover equality is expected to stay well below
definition accuracy. Per-site failures go to /tmp/ts-core/ts-eval-failures-*.txt.
