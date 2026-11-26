//! TypeScript navigation benchmark over committed ground truth.
//!
//! tests/ts-eval/cases.json comes from scripts/dev/ts-eval/gen-cases.mjs
//! (tsc --lsp as an offline oracle). This runner only reads that JSON and
//! the sources on disk; it never starts tsc or node:
//!
//!   cargo test --lib lang::ts::eval -- --ignored --nocapture
//!
//! exact: the first location is on a truth line and not approximate;
//! hit: some location is on a truth line; hover: the declared signature's
//! first line equals tsc's quick info (whitespace-normalized).

use super::query::{definition_sync, hover_sync};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

fn norm(s: &str) -> String {
    let first = s.lines().next().unwrap_or("");
    let first = first.strip_prefix("(alias) ").unwrap_or(first);
    first.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
#[ignore]
fn ts_eval() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()
        .unwrap();
    for set in ["cases.json", "holdout.json"] {
        if let Ok(raw) = std::fs::read_to_string(repo.join("tests/ts-eval").join(set)) {
            println!(
                "
### {set}"
            );
            run_set(&repo, &raw, set);
        }
    }
}

fn run_set(repo: &Path, raw: &str, set: &str) {
    let v: serde_json::Value = serde_json::from_str(raw).unwrap();
    let cases = v["cases"].as_array().unwrap();
    let ws = repo.to_string_lossy().to_string();
    // (total, exact, hit, hover exact, hover returned)
    let mut by_cat: BTreeMap<String, [u32; 5]> = BTreeMap::new();
    let mut times = Vec::new();
    let mut failures = Vec::new();
    let mut stale = 0;
    let cold = Instant::now();
    let mut first = true;
    let mut cold_ms = 0.0;
    for c in cases {
        let cat = c["category"].as_str().unwrap().to_string();
        let file = repo.join(c["file"].as_str().unwrap());
        let offset = c["offset"].as_u64().unwrap() as u32;
        let text = std::fs::read_to_string(&file).ok();
        // Sources change after truth generation: skip sites whose
        // identifier moved (the generator can be rerun to refresh them).
        let name = c["name"].as_str().unwrap_or("");
        let here: String = text
            .as_deref()
            .unwrap_or("")
            .encode_utf16()
            .skip(offset as usize)
            .take(name.encode_utf16().count())
            .map(|u| char::from_u32(u as u32).unwrap_or('?'))
            .collect();
        if here != name {
            stale += 1;
            continue;
        }
        let fp = file.to_string_lossy().to_string();
        let t0 = Instant::now();
        let def = definition_sync(&ws, &fp, text.clone(), offset);
        let hover = hover_sync(&ws, &fp, text, offset);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if first {
            cold_ms = cold.elapsed().as_secs_f64() * 1000.0;
            first = false;
        } else {
            times.push(ms);
        }
        let truth: Vec<(String, u64)> = c["truth"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                let p = repo.join(t["file"].as_str().unwrap());
                (
                    p.canonicalize().unwrap_or(p).to_string_lossy().to_string(),
                    t["line"].as_u64().unwrap(),
                )
            })
            .collect();
        let on_truth =
            |path: &str, line: u32| truth.iter().any(|(p, l)| p == path && *l == line as u64);
        let row = by_cat.entry(cat.clone()).or_default();
        row[0] += 1;
        let exact = def
            .locations
            .first()
            .is_some_and(|l| on_truth(&l.path, l.line))
            && !def.approximate;
        let hit = def.locations.iter().any(|l| on_truth(&l.path, l.line));
        row[1] += exact as u32;
        row[2] += hit as u32;
        if let Some(h) = &hover {
            row[4] += 1;
            if norm(&h.signature) == norm(c["hover"].as_str().unwrap_or("")) {
                row[3] += 1;
            }
        }
        if !exact {
            let got = def
                .locations
                .first()
                .map(|l| format!("{}:{}", l.path.trim_start_matches(&ws), l.line))
                .unwrap_or_else(|| "-".into());
            failures.push(format!(
                "{cat} {}:{}:{} {} -> {got} (want {}:{})",
                c["file"].as_str().unwrap(),
                c["line"],
                c["column"],
                c["name"].as_str().unwrap(),
                c["truth"][0]["file"].as_str().unwrap(),
                c["truth"][0]["line"]
            ));
        }
    }
    let mut total = [0u32; 5];
    println!("\n| category | sites | exact | hit | hover = tsc | hover returned |\n|---|---|---|---|---|---|");
    let pct = |a: u32, b: u32| {
        if b == 0 {
            0.0
        } else {
            100.0 * a as f64 / b as f64
        }
    };
    for (cat, r) in &by_cat {
        println!(
            "| {cat} | {} | {:.0}% | {:.0}% | {:.0}% | {:.0}% |",
            r[0],
            pct(r[1], r[0]),
            pct(r[2], r[0]),
            pct(r[3], r[0]),
            pct(r[4], r[0])
        );
        for i in 0..5 {
            total[i] += r[i];
        }
    }
    println!(
        "| **all** | {} | {:.1}% | {:.1}% | {:.1}% | {:.1}% |",
        total[0],
        pct(total[1], total[0]),
        pct(total[2], total[0]),
        pct(total[3], total[0]),
        pct(total[4], total[0])
    );
    println!("stale sites skipped: {stale}");
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let q = |p: f64| {
        times
            .get(((times.len() as f64 - 1.0) * p) as usize)
            .copied()
            .unwrap_or(0.0)
    };
    println!("\ntimings (definition + hover per site): cold first {cold_ms:.1} ms, warm p50 {:.2} ms, p95 {:.2} ms, max {:.2} ms", q(0.5), q(0.95), q(1.0));
    let dump = std::env::var("TS_EVAL_FAILURES").is_ok();
    std::fs::create_dir_all("/tmp/ts-core").ok();
    std::fs::write(
        format!("/tmp/ts-core/ts-eval-failures-{set}.txt"),
        failures.join("\n"),
    )
    .ok();
    if dump {
        for f in &failures {
            println!("{f}");
        }
    }
}

/// TS_PROBE="relative/file.ts:utf16offset" prints definition and hover.
#[test]
#[ignore]
fn ts_probe() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()
        .unwrap();
    let Ok(probe) = std::env::var("TS_PROBE") else {
        return;
    };
    for p in probe.split(',') {
        let (file, off) = p.rsplit_once(':').unwrap();
        let f = repo.join(file).to_string_lossy().to_string();
        let ws = repo.to_string_lossy().to_string();
        println!(
            "{p}: {:?}",
            definition_sync(&ws, &f, None, off.parse().unwrap())
                .locations
                .iter()
                .map(|l| format!("{}:{}", l.path, l.line))
                .collect::<Vec<_>>()
        );
        println!(
            "  hover: {:?}",
            hover_sync(&ws, &f, None, off.parse().unwrap()).map(|h| h.signature)
        );
    }
}

/// TS_PROBE_FILE=path prints a scan summary.
#[test]
#[ignore]
fn ts_probe_file() {
    let Ok(p) = std::env::var("TS_PROBE_FILE") else {
        return;
    };
    let text = std::fs::read_to_string(&p).unwrap();
    let m = super::nav::parse(Path::new(&p), text);
    for (i, d) in m
        .decls
        .iter()
        .enumerate()
        .filter(|(_, d)| {
            d.container == super::scan::NONE && (d.scope == 0 || d.scope == super::scan::NONE)
        })
        .take(40)
    {
        println!(
            "decl {i} {:?} {} exported={} body={} members={}",
            d.kind,
            d.name,
            d.exported,
            d.body_scope,
            d.members.len()
        );
    }
    for e in m.exports.iter().take(40) {
        println!("export {} container={} {:?}", e.name, e.container, e.what);
    }
    println!("is_module={} scopes={}", m.is_module, m.scopes.len());
}

/// First-jump latency on this repo: cold (nothing cached) versus after
/// ts_prime. Run in release:
///   cargo test --release --lib lang::ts::eval::ts_first_jump -- --ignored --nocapture
#[test]
#[ignore]
fn ts_first_jump() {
    use super::query::{prime_sync, reset_caches};
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()
        .unwrap();
    let ws = repo.to_string_lossy().to_string();
    let file = repo.join("src/ui/Modal.tsx");
    let text = std::fs::read_to_string(&file).unwrap();
    // A DOM type (needs the global index) and a local import (does not).
    let global = text.find("HTMLElement").expect("site") as u32;
    let local = text.find("useEffect").expect("site") as u32;
    let fp = file.to_string_lossy().to_string();
    let ms = |f: &mut dyn FnMut()| {
        let t = Instant::now();
        f();
        t.elapsed().as_secs_f64() * 1000.0
    };
    for round in 0..3 {
        reset_caches();
        let cold_local = ms(&mut || {
            assert!(!definition_sync(&ws, &fp, Some(text.clone()), local)
                .locations
                .is_empty())
        });
        let cold_global = ms(&mut || {
            assert!(!definition_sync(&ws, &fp, Some(text.clone()), global)
                .locations
                .is_empty())
        });
        reset_caches();
        let prime = ms(&mut || {
            prime_sync(&ws);
        });
        let primed_global = ms(&mut || {
            assert!(!definition_sync(&ws, &fp, Some(text.clone()), global)
                .locations
                .is_empty())
        });
        let warm = ms(&mut || {
            assert!(!definition_sync(&ws, &fp, Some(text.clone()), global)
                .locations
                .is_empty())
        });
        println!("round {round}: cold first jump {cold_local:.1} ms (import) / {:.1} ms (DOM type, incl. index build); prime {prime:.1} ms in background; primed first jump {primed_global:.1} ms; warm {warm:.2} ms", cold_local + cold_global);
    }
}
