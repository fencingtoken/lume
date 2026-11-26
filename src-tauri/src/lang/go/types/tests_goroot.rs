//! Env-gated check against a real GOROOT and the go-eval truth file.
//!
//! LUME_GO_TRUTH=tests/go-eval/goroot.truth.json GOROOT=/path/to/go \
//!   cargo test --lib types::tests_goroot -- --ignored --nocapture
//! Never runs go or gopls: the truth file was generated offline.

use super::*;
use regex::Regex;
use std::collections::BTreeMap;

fn squash(text: &str) -> String {
    let first = text.split('\n').next().unwrap_or("");
    let rules: &[(&str, &str)] = &[
        (r"\s*//.*$", ""),
        (r"^type parameter\s+", ""),
        (
            r"^(field|var|const|type|func|package|param|result|receiver)\s+",
            "",
        ),
    ];
    let mut s = first.to_string();
    for (re, rep) in rules {
        s = Regex::new(re).unwrap().replace(&s, *rep).to_string();
    }
    s = Regex::new(r"\)\.(\w)")
        .unwrap()
        .replace(&s, ") $1")
        .to_string();
    s = expand_groups(&s);
    for (re, rep) in [
        (r#"\s*\("[^"]*"\)$"#, ""),
        (r"\b[A-Za-z_]\w*\.([A-Za-z_*\[])", "$1"),
        (r"\s*=.*$", ""),
        (r"\s*untyped \w+", ""),
        (r"\b(struct|interface)\s*\{.*$", "$1"),
        (r"\s+", " "),
    ] {
        let r = Regex::new(re).unwrap();
        s = if re.contains("untyped")
            || re.starts_with(r"\s*\(")
            || re.starts_with(r"\s*=")
            || re.starts_with(r"\b(struct")
        {
            r.replace(&s, rep).to_string()
        } else {
            r.replace_all(&s, rep).to_string()
        };
    }
    s.trim().to_string()
}

fn expand_groups(text: &str) -> String {
    let re = Regex::new(r"\(([^()]*)\)").unwrap();
    re.replace_all(text, |c: &regex::Captures| {
        let inner = &c[1];
        let mut items: Vec<String> = inner.split(',').map(|s| s.trim().to_string()).collect();
        let named = Regex::new(r"^\w+ \S").unwrap();
        if !items.iter().any(|s| named.is_match(s)) {
            return c[0].to_string();
        }
        let word = Regex::new(r"^\w+$").unwrap();
        let next_re = Regex::new(r"^\w+ (.+)$").unwrap();
        for i in (0..items.len().saturating_sub(1)).rev() {
            let next = next_re.captures(&items[i + 1]).map(|m| m[1].to_string());
            if let (true, Some(n)) = (word.is_match(&items[i]), next) {
                items[i] = format!("{} {}", items[i], n);
            }
        }
        format!("({})", items.join(", "))
    })
    .to_string()
}

#[test]
#[ignore]
fn goroot_truth() {
    let (Ok(truth), Ok(goroot)) = (std::env::var("LUME_GO_TRUTH"), std::env::var("GOROOT")) else {
        eprintln!("set LUME_GO_TRUTH and GOROOT");
        return;
    };
    for truth in truth.split(',') {
        run_truth(truth, &goroot);
    }
}

fn run_truth(truth: &str, goroot: &str) {
    let text = std::fs::read_to_string(truth).unwrap();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    // The truth was generated with the corpus toolchain (corpora.json).
    let corpora = Path::new(truth).with_file_name("corpora.json");
    let name = v["corpus"].as_str().unwrap_or("").to_string();
    let toolchain = std::fs::read_to_string(&corpora)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|c| c[&name]["toolchain"].as_str().map(str::to_string));
    let modcache0 = std::env::var("GOMODCACHE")
        .unwrap_or_else(|_| format!("{}/go/pkg/mod", std::env::var("HOME").unwrap_or_default()));
    let arch = if std::env::consts::ARCH == "aarch64" {
        "arm64"
    } else {
        "amd64"
    };
    let alt = toolchain.map(|t| {
        PathBuf::from(format!(
            "{modcache0}/golang.org/toolchain@v0.0.1-{t}.darwin-{arch}"
        ))
    });
    let goroot_owned = alt
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(goroot.to_string());
    let goroot = goroot_owned.as_str();
    let corpus = v["root"]
        .as_str()
        .unwrap_or("${GOROOT}/src")
        .replace("${GOROOT}", goroot);
    let modcache = std::env::var("GOMODCACHE")
        .unwrap_or_else(|_| format!("{}/go/pkg/mod", std::env::var("HOME").unwrap_or_default()));
    let groot = PathBuf::from(goroot);
    let mc = PathBuf::from(&modcache);
    let env: GoEnv = Arc::new(move |k: &str| match k {
        "GOROOT" => Some(groot.clone()),
        "GOMODCACHE" => Some(mc.clone()),
        _ => None,
    });
    let expand = |s: &str| {
        s.replace("${CORPUS}", &corpus)
            .replace("${GOROOT}", goroot)
            .replace("${GOMODCACHE}", &modcache)
    };
    let mut c = Checker::new(&corpus, env);
    let started = std::time::Instant::now();
    let only = std::env::var("LUME_GO_ONLY").ok();
    let mut stats: BTreeMap<String, (u32, u32, u32, u32)> = BTreeMap::new();
    for site in v["sites"].as_array().unwrap() {
        let cat = site["category"].as_str().unwrap_or("").to_string();
        if only.as_ref().is_some_and(|o| o != &cat) {
            continue;
        }
        let file = expand(site["file"].as_str().unwrap());
        let off = site["byteOffset"].as_u64().unwrap() as u32;
        let e = stats.entry(cat.clone()).or_default();
        if let Some(defs) = site["truth"]["definition"].as_array() {
            e.0 += 1;
            let got = c.definition_at(Path::new(&file), off);
            let ok = got.as_ref().is_some_and(|d| {
                let src = std::fs::read_to_string(&d.path).unwrap_or_default();
                let line = src[..d.span.start as usize].matches('\n').count() + 1;
                let col = d.span.start as usize
                    - src[..d.span.start as usize]
                        .rfind('\n')
                        .map_or(0, |i| i + 1)
                    + 1;
                defs.iter().any(|t| {
                    expand(t["file"].as_str().unwrap()) == d.path
                        && t["line"].as_u64() == Some(line as u64)
                        && t["col"].as_u64() == Some(col as u64)
                })
            });
            if ok {
                e.1 += 1;
            } else {
                eprintln!(
                    "DEF MISS [{cat}] {} {} got {:?}",
                    site["id"],
                    site["object"],
                    got.map(|d| (d.path, d.span))
                );
            }
        }
        if let Some(h) = site["truth"]["hover"].as_str() {
            e.2 += 1;
            let got = c
                .hover_at(Path::new(&file), off)
                .map(|h| h.signature)
                .unwrap_or_default();
            if squash(&got) == squash(h) {
                e.3 += 1;
            } else {
                eprintln!(
                    "HOVER [{cat}] {}\n   want {:?}\n   got  {:?}",
                    site["id"],
                    squash(h),
                    squash(&got)
                );
            }
        }
    }
    eprintln!("== {truth} in {:?}", started.elapsed());
    for (cat, (d, dok, h, hok)) in &stats {
        eprintln!("{cat:24} def {dok}/{d}  hover {hok}/{h}");
    }
}

/// Every file of GOROOT/src (testdata excluded): file_uses and a hover per
/// identifier class must not panic. LUME_GO_STRESS=1 GOROOT=... to run.
#[test]
#[ignore]
fn goroot_stress_no_panic() {
    let (Ok(_), Ok(goroot)) = (std::env::var("LUME_GO_STRESS"), std::env::var("GOROOT")) else {
        return;
    };
    let src = PathBuf::from(&goroot).join("src");
    let groot = PathBuf::from(&goroot);
    let env: GoEnv = Arc::new(move |k: &str| (k == "GOROOT").then(|| groot.clone()));
    let mut c = Checker::new(&src.to_string_lossy(), env);
    let mut stack = vec![src.clone()];
    let mut files = Vec::new();
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            let p = e.path();
            let n = e.file_name().to_string_lossy().to_string();
            if p.is_dir() && n != "testdata" {
                stack.push(p);
            } else if n.ends_with(".go") {
                files.push(p);
            }
        }
    }
    files.sort();
    let limit: usize = std::env::var("LUME_GO_STRESS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(usize::MAX);
    let started = std::time::Instant::now();
    let mut uses = 0usize;
    let mut panics = 0;
    for (i, f) in files.iter().enumerate().take(limit) {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let u = c.file_uses(f);
            for (span, _) in u.iter().step_by(37) {
                c.hover_at(f, span.start);
            }
            u.len()
        }));
        match r {
            Ok(n) => uses += n,
            Err(_) => {
                panics += 1;
                eprintln!("PANIC in {}", f.display());
                c.clear();
            }
        }
        if i % 500 == 0 {
            eprintln!("{i} files, {uses} uses, {:?}", started.elapsed());
        }
    }
    eprintln!(
        "done: {} files, {uses} uses, {panics} panics, {:?}",
        files.len().min(limit),
        started.elapsed()
    );
    assert_eq!(panics, 0);
}
