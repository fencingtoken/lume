//! Env-gated budgets on a real GOROOT (never runs go or gopls):
//!
//!   GOROOT=$(go env GOROOT) cargo test --release --lib xref::tests_goroot -- --ignored --nocapture
//!
//! Workspace is GOROOT/src/net/http; budgets from the xref task:
//! definition/hover p95 < 50 ms warm and < 800 ms cold, references < 1.5 s cold.

use super::checker::CheckerEngine;
use super::engine::Engine;
use super::locate::utf16_offset;
use super::state::{Request, XrefState};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn goroot() -> Option<PathBuf> {
    let root = PathBuf::from(std::env::var_os("GOROOT")?);
    root.join("src/net/http/client.go")
        .is_file()
        .then_some(root)
}

fn state(goroot: &Path) -> XrefState {
    let goroot = goroot.to_path_buf();
    XrefState::new(Arc::new(move |ws: &Path| {
        let g = goroot.clone();
        let env = Arc::new(move |key: &str| match key {
            "GOROOT" => Some(g.clone()),
            _ => None,
        });
        Box::new(CheckerEngine::new(ws, env)) as Box<dyn Engine>
    }))
}

fn request(ws: &Path, file: &Path, src: &str, byte: usize) -> Request {
    Request {
        workspace: ws.to_string_lossy().into_owned(),
        path: file.to_string_lossy().into_owned(),
        text: None,
        offset: utf16_offset(src, byte as u32),
    }
}

fn p95(mut v: Vec<Duration>) -> Duration {
    v.sort();
    v[(v.len() * 95 / 100).min(v.len() - 1)]
}

#[test]
#[ignore]
fn net_http_budgets() {
    let Some(goroot) = goroot() else {
        eprintln!("GOROOT not set or without src/net/http: skipped");
        return;
    };
    let ws = goroot.join("src/net/http");
    let file = ws.join("client.go");
    let src = std::fs::read_to_string(&file).unwrap();
    let site = src.find("func (c *Client) Do(").unwrap() + "func (c *Client) ".len();

    let s = state(&goroot);
    let t = Instant::now();
    let defs = super::definition_sync(&s, "p", request(&ws, &file, &src, site)).unwrap();
    let cold_def = t.elapsed();
    assert_eq!(defs.len(), 1);
    let t = Instant::now();
    let hover = super::hover_sync(&state(&goroot), "p", request(&ws, &file, &src, site)).unwrap();
    let cold_hover = t.elapsed();
    assert!(hover.is_some_and(|h| h.signature.contains("Do(req *Request)")));

    // Warm: identifiers across the file on the warmed session.
    let mut warm = Vec::new();
    let mut resolved = 0;
    for (i, _) in src.match_indices(".").step_by(5).take(120) {
        let t = Instant::now();
        let d = super::definition_sync(&s, "p", request(&ws, &file, &src, i + 1)).unwrap();
        let _ = super::hover_sync(&s, "p", request(&ws, &file, &src, i + 1)).unwrap();
        warm.push(t.elapsed() / 2);
        resolved += usize::from(!d.is_empty());
    }

    let t = Instant::now();
    let refs =
        super::references_sync(&state(&goroot), "p", request(&ws, &file, &src, site)).unwrap();
    let cold_refs = t.elapsed();
    let t = Instant::now();
    let refs_warm = super::references_sync(&s, "p", request(&ws, &file, &src, site)).unwrap();
    let warm_refs = t.elapsed();
    let iface = src.find("Transport RoundTripper").unwrap() + "Transport ".len();
    let t = Instant::now();
    let impls = super::implementations_sync(&s, "p", request(&ws, &file, &src, iface)).unwrap();
    let impl_time = t.elapsed();

    eprintln!(
        "cold def {cold_def:?} cold hover {cold_hover:?} warm p95 {:?} ({resolved}/{} resolved)\n\
         refs cold {cold_refs:?} ({} hits) warm {warm_refs:?} ({}) impls RoundTripper {impl_time:?} ({})",
        p95(warm.clone()),
        warm.len(),
        refs.len(),
        refs_warm.len(),
        impls.len()
    );
    if !cfg!(debug_assertions) {
        assert!(cold_def < Duration::from_millis(800) && cold_hover < Duration::from_millis(800));
        assert!(p95(warm) < Duration::from_millis(50));
        assert!(cold_refs < Duration::from_millis(1500));
    }
    assert!(refs.len() >= 5, "{refs:?}");
    assert!(
        impls.iter().any(|i| i.location.name == "Transport"),
        "{impls:?}"
    );
}
