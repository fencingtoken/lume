//! Java navigation benchmark over offline ground truth.
//!
//! tests/java-eval/cases.json (tuning) and holdout.json (acceptance) come
//! from scripts/dev/java-eval/TruthGen.java, which runs the JDK compiler API
//! by hand on a developer machine. The corpora live in the git-ignored
//! tests/java-eval/private/ (see scripts/dev/java-eval/README.md). This
//! runner only reads that JSON and the sources on disk; it never starts a
//! JDK, javac or any other process:
//!
//!   cargo test --lib lang::java::eval -- --ignored --nocapture
//!
//! exact: the first location is on a truth line and not approximate;
//! hit: some location is on a truth line. Sites whose declaration is in the
//! JDK (java.lang.String and so on) are flagged external and reported in a
//! separate table, outside the main score.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

use super::query::{definition_sync, reset_caches};

fn repo() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()
        .unwrap()
}

#[test]
#[ignore]
fn java_eval() {
    let repo = repo();
    for set in ["cases.json", "holdout.json"] {
        if let Ok(raw) = std::fs::read_to_string(repo.join("tests/java-eval").join(set)) {
            println!("\n### {set}");
            run_set(&repo, &raw, set);
        }
    }
}

fn pct(a: u32, b: u32) -> f64 {
    if b == 0 {
        0.0
    } else {
        100.0 * a as f64 / b as f64
    }
}

fn run_set(repo: &Path, raw: &str, set: &str) {
    let v: serde_json::Value = serde_json::from_str(raw).unwrap();
    let cases = v["cases"].as_array().unwrap();
    // The workspace is the corpus checkout a site belongs to, the way a
    // reader would open it: tests/java-eval/private/<project>.
    let private = repo.join("tests/java-eval/private");
    // (total, exact, hit)
    let mut by_cat: BTreeMap<String, [u32; 3]> = BTreeMap::new();
    // (total, returned any location)
    let mut external: BTreeMap<String, [u32; 2]> = BTreeMap::new();
    let mut times = Vec::new();
    let mut failures = Vec::new();
    let (mut stale, mut missing) = (0, 0);
    let mut cold_ms = None;
    // Cold first jump: nothing indexed or parsed yet.
    reset_caches();
    for c in cases {
        let cat = c["category"].as_str().unwrap().to_string();
        let rel = c["file"].as_str().unwrap();
        let file = repo.join(rel);
        let offset = c["offset"].as_u64().unwrap() as u32;
        let Ok(text) = std::fs::read_to_string(&file) else {
            missing += 1;
            continue;
        };
        // Skip sites whose identifier moved since the truth was generated.
        let name = c["name"].as_str().unwrap_or("");
        let here = String::from_utf16_lossy(
            &text
                .encode_utf16()
                .skip(offset as usize)
                .take(name.encode_utf16().count())
                .collect::<Vec<_>>(),
        );
        if here != name {
            stale += 1;
            continue;
        }
        let project = Path::new(rel)
            .strip_prefix("tests/java-eval/private")
            .ok()
            .and_then(|p| p.components().next())
            .map(|p| private.join(p))
            .unwrap_or_else(|| repo.to_path_buf());
        let ws = project.to_string_lossy().to_string();
        let fp = file.to_string_lossy().to_string();
        let t0 = Instant::now();
        let def = definition_sync(&ws, &fp, Some(text), offset);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if cold_ms.is_none() {
            cold_ms = Some(ms);
        } else {
            times.push(ms);
        }
        if c["external"].as_bool() == Some(true) {
            let row = external.entry(cat).or_default();
            row[0] += 1;
            row[1] += !def.locations.is_empty() as u32;
            continue;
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
        let on_truth = |path: &str, line: u32| {
            let p = Path::new(path);
            let p = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
            let p = p.to_string_lossy();
            truth.iter().any(|(t, l)| *t == p && *l == line as u64)
        };
        let exact = !def.approximate
            && def
                .locations
                .first()
                .is_some_and(|l| on_truth(&l.path, l.line));
        let hit = def.locations.iter().any(|l| on_truth(&l.path, l.line));
        let row = by_cat.entry(cat.clone()).or_default();
        row[0] += 1;
        row[1] += exact as u32;
        row[2] += hit as u32;
        if !exact {
            let root = repo.to_string_lossy().to_string();
            let got = def
                .locations
                .first()
                .map(|l| format!("{}:{}", l.path.trim_start_matches(&root), l.line))
                .unwrap_or_else(|| "-".into());
            failures.push(format!(
                "{cat} {rel}:{}:{} {name} -> {got} (want {}:{})",
                c["line"],
                c["column"],
                c["truth"][0]["file"].as_str().unwrap(),
                c["truth"][0]["line"]
            ));
        }
    }
    println!("\n| category | sites | exact | hit |\n|---|---|---|---|");
    let mut total = [0u32; 3];
    for (cat, r) in &by_cat {
        println!(
            "| {cat} | {} | {:.0}% | {:.0}% |",
            r[0],
            pct(r[1], r[0]),
            pct(r[2], r[0])
        );
        for i in 0..3 {
            total[i] += r[i];
        }
    }
    println!(
        "| **all** | {} | {:.1}% | {:.1}% |",
        total[0],
        pct(total[1], total[0]),
        pct(total[2], total[0])
    );
    println!("\nexternal (JDK declarations, not scored)\n\n| category | sites | returned a location |\n|---|---|---|");
    for (cat, r) in &external {
        println!("| {cat} | {} | {:.0}% |", r[0], pct(r[1], r[0]));
    }
    println!("\nstale sites skipped: {stale}; sites in missing files: {missing}");
    if missing > 0 {
        println!("corpora missing: see scripts/dev/java-eval/README.md to clone them");
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let q = |p: f64| {
        times
            .get(((times.len() as f64 - 1.0) * p) as usize)
            .copied()
            .unwrap_or(0.0)
    };
    println!(
        "\ntimings (definition per site): cold first {:.1} ms, warm p50 {:.2} ms, p95 {:.2} ms, max {:.2} ms",
        cold_ms.unwrap_or(0.0),
        q(0.5),
        q(0.95),
        q(1.0)
    );
    std::fs::create_dir_all("/tmp/java-eval").ok();
    std::fs::write(
        format!("/tmp/java-eval/java-eval-failures-{set}.txt"),
        failures.join("\n"),
    )
    .ok();
    if std::env::var("JAVA_EVAL_FAILURES").is_ok() {
        for f in &failures {
            println!("{f}");
        }
    }
}
