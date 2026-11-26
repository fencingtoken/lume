//! Debug probes for the native TS/JS and Java navigation. They print what the
//! navigation answers for given sites; they assert nothing, so they live here
//! and not among the tests (they used to be #[ignore] tests in
//! src/lang/ts/eval.rs and src/lang/java/tests.rs). Not part of the app.
//!
//!   cargo run --example lang_probe --manifest-path src-tauri/Cargo.toml -- <command> <args>
//!
//! Commands:
//!
//!   ts <file.ts:utf16offset>[,<file:offset>...]
//!       Definition locations and hover signature at each site. Paths are
//!       relative to the repository root, which is also the workspace.
//!   ts-scan <path>
//!       Scan summary of one TS/JS file: top-level declarations (first 40),
//!       exports (first 40), module flag and scope count.
//!   java <rel/File.java:line:col>[;<rel:line:col>...]
//!       Definitions at 1-based line/column sites; paths are relative to
//!       tests/java-eval/private and the project is the first path segment.
#![allow(dead_code, unused_imports)]

#[path = "../../src/blocking.rs"]
mod blocking;
mod lang;

use lang::{java, ts};
use std::path::{Path, PathBuf};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().expect("repository root")
}

fn ts_sites(sites: &str) {
    let repo = repo();
    let ws = repo.to_string_lossy().to_string();
    for site in sites.split(',').filter(|s| !s.is_empty()) {
        let (file, off) = site.rsplit_once(':').expect("site is file:offset");
        let off: u32 = off.parse().expect("offset is a number");
        let f = repo.join(file).to_string_lossy().to_string();
        let locations: Vec<String> = ts::query::definition_sync(&ws, &f, None, off)
            .locations
            .iter()
            .map(|l| format!("{}:{}", l.path, l.line))
            .collect();
        println!("{site}: {locations:?}");
        println!("  hover: {:?}", ts::query::hover_sync(&ws, &f, None, off).map(|h| h.signature));
    }
}

fn ts_scan(path: &str) {
    let text = std::fs::read_to_string(path).expect("readable file");
    let m = ts::nav::parse(Path::new(path), text);
    for (i, d) in m
        .decls
        .iter()
        .enumerate()
        .filter(|(_, d)| d.container == ts::scan::NONE && (d.scope == 0 || d.scope == ts::scan::NONE))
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

fn java_sites(sites: &str) {
    let private = repo().join("tests/java-eval/private");
    for s in sites.split(';').filter(|s| !s.is_empty()) {
        let mut it = s.rsplitn(3, ':');
        let col: usize = it.next().unwrap().parse().expect("column");
        let line: usize = it.next().expect("line").parse().expect("line");
        let rel = it.next().expect("path");
        let file = private.join(rel);
        let text = std::fs::read_to_string(&file).expect("readable file");
        let l = text.lines().nth(line - 1).unwrap_or("");
        let before: usize = text.lines().take(line - 1).map(|x| x.encode_utf16().count() + 1).sum();
        let off = before + l.chars().take(col - 1).map(|c| c.len_utf16()).sum::<usize>();
        let proj = private.join(Path::new(rel).components().next().unwrap());
        let d = java::query::definition_sync(&proj.to_string_lossy(), &file.to_string_lossy(), Some(text.clone()), off as u32);
        println!("\n{s}\n  {}", l.trim());
        for loc in &d.locations {
            println!(
                "  -> {}:{} {}",
                loc.path.trim_start_matches(&*private.to_string_lossy()),
                loc.line,
                loc.signature.clone().unwrap_or_default()
            );
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match (args.first().map(String::as_str), args.get(1)) {
        (Some("ts"), Some(sites)) => ts_sites(sites),
        (Some("ts-scan"), Some(path)) => ts_scan(path),
        (Some("java"), Some(sites)) => java_sites(sites),
        _ => {
            eprintln!("usage: lang_probe ts <file:offset,...> | ts-scan <path> | java <rel:line:col;...>");
            std::process::exit(2);
        }
    }
}
