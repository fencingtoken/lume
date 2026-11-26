//! File-only go env resolution on temp directories.

use super::env::*;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

fn goroot(dir: &Path, version: &str) -> PathBuf {
    fs::create_dir_all(dir.join("src/runtime")).unwrap();
    fs::write(dir.join("VERSION"), format!("{version}\ntime 2024\n")).unwrap();
    dir.to_path_buf()
}

fn sources(home: &Path, vars: &[(&str, String)]) -> EnvSources {
    EnvSources {
        vars: vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect::<HashMap<_, _>>(),
        home: Some(home.to_path_buf()),
        system_roots: Vec::new(),
        want_version: None,
    }
}

#[test]
fn env_vars_win_and_gopath_defaults_to_home_go() {
    let home = crate::lang::go::test_support::temp_dir("env-vars");
    let root = goroot(&home.join("custom/go"), "go1.22.1");
    fs::create_dir_all(home.join("go/pkg/mod")).unwrap();
    let s = sources(&home, &[("GOROOT", root.to_string_lossy().to_string())]);
    assert_eq!(file_go_env("GOROOT", &s), Some(root));
    assert_eq!(file_go_env("GOPATH", &s), Some(home.join("go")));
    assert_eq!(file_go_env("GOMODCACHE", &s), Some(home.join("go/pkg/mod")));
    // A GOROOT variable pointing at nothing is ignored.
    let s = sources(&home, &[("GOROOT", "/nonexistent/go".to_string())]);
    assert_eq!(file_go_env("GOROOT", &s), None);
}

#[test]
fn config_file_and_toolchains_on_disk() {
    let home = crate::lang::go::test_support::temp_dir("env-files");
    let cache = home.join("cache/mod");
    fs::create_dir_all(&cache).unwrap();
    let cfg = home.join("goenv-file");
    fs::write(
        &cfg,
        format!("# go env -w\nGOMODCACHE={}\n", cache.display()),
    )
    .unwrap();
    let old = goroot(&home.join(".goenv/versions/1.21.0"), "go1.21.0");
    let new = goroot(&home.join(".goenv/versions/1.23.0"), "go1.23.0");
    let tc = goroot(
        &cache.join("golang.org/toolchain@v0.0.1-go1.25.0.darwin-arm64"),
        "go1.25.0",
    );
    let mut s = sources(&home, &[("GOENV", cfg.to_string_lossy().to_string())]);
    assert_eq!(file_go_env("GOMODCACHE", &s), Some(cache.clone()));
    // Newest toolchain wins without a preference; a wanted version picks its match.
    assert_eq!(file_go_env("GOROOT", &s), Some(tc.clone()));
    s.want_version = Some("go1.23".into());
    assert_eq!(file_go_env("GOROOT", &s), Some(new));
    s.want_version = Some("go1.21.0".into());
    assert_eq!(file_go_env("GOROOT", &s), Some(old));
    let sys = goroot(&home.join("usr/local/go"), "go1.24.2");
    let s2 = EnvSources {
        system_roots: vec![sys.clone()],
        ..sources(&home.join("nohome"), &[])
    };
    assert_eq!(file_go_env("GOROOT", &s2), Some(sys));
    let env = file_only_env(s);
    assert_eq!(env("GOMODCACHE"), Some(cache));
}

#[test]
fn goenv_version_picks_goroot_and_gopath() {
    // goenv's shell integration exports GOROOT and GOPATH=~/go/<version>;
    // an app started from the Dock only has the files.
    let home = crate::lang::go::test_support::temp_dir("env-goenv");
    let selected = goroot(&home.join(".goenv/versions/1.23.0"), "go1.23.0");
    goroot(&home.join(".goenv/versions/1.24.0"), "go1.24.0");
    fs::write(home.join(".goenv/version"), "1.23.0\n").unwrap();
    let modcache = home.join("go/1.23.0/pkg/mod");
    goroot(
        &modcache.join("golang.org/toolchain@v0.0.1-go1.25.0.darwin-arm64"),
        "go1.25.0",
    );
    fs::create_dir_all(home.join("go/pkg/mod")).unwrap();
    let s = sources(&home, &[]);
    assert_eq!(file_go_env("GOPATH", &s), Some(home.join("go/1.23.0")));
    assert_eq!(file_go_env("GOMODCACHE", &s), Some(modcache));
    // Not the newest toolchain on disk: modules.rs selects that per go.mod.
    assert_eq!(file_go_env("GOROOT", &s), Some(selected));
    let off = sources(&home, &[("GOENV_DISABLE_GOPATH", "1".to_string())]);
    assert_eq!(file_go_env("GOPATH", &off), Some(home.join("go")));
    let other = sources(&home, &[("GOENV_VERSION", "1.24.0".to_string())]);
    assert_eq!(file_go_env("GOROOT", &other), Some(home.join(".goenv/versions/1.24.0")));
    // No such GOPATH directory: the plain default.
    assert_eq!(file_go_env("GOPATH", &other), Some(home.join("go")));
}
