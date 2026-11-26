//! File-only go env resolution: GOROOT, GOPATH and GOMODCACHE from
//! environment variables, the go env config file and toolchains found on
//! disk. Never runs the go command.

use super::GoEnv;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Inputs of the resolver, injectable for tests.
#[derive(Clone, Debug, Default)]
pub struct EnvSources {
    /// Process environment (GOROOT, GOPATH, GOMODCACHE, GOENV, HOME).
    pub vars: HashMap<String, String>,
    pub home: Option<PathBuf>,
    /// Fixed install locations probed for a GOROOT, in order.
    pub system_roots: Vec<PathBuf>,
    /// Preferred toolchain version ("go1.23.0" or "1.23"), e.g. from go.mod.
    pub want_version: Option<String>,
}

impl EnvSources {
    /// Snapshot of this process: env vars, HOME and the usual install dirs.
    pub fn from_process() -> EnvSources {
        let vars: HashMap<String, String> = std::env::vars().collect();
        let home = vars.get("HOME").map(PathBuf::from);
        let system_roots = [
            "/usr/local/go",
            "/opt/homebrew/opt/go/libexec",
            "/usr/lib/go",
            "/usr/local/opt/go/libexec",
        ]
        .iter()
        .map(PathBuf::from)
        .collect();
        EnvSources {
            vars,
            home,
            system_roots,
            want_version: None,
        }
    }

    fn var(&self, key: &str) -> Option<String> {
        self.vars
            .get(key)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }

    /// The go env config file: $GOENV, else the user config dir go/env.
    pub fn config_file(&self) -> Option<PathBuf> {
        if let Some(p) = self.var("GOENV") {
            return (p != "off").then(|| PathBuf::from(p));
        }
        let home = self.home.as_ref()?;
        let mac = home.join("Library/Application Support/go/env");
        if mac.is_file() {
            return Some(mac);
        }
        let xdg = self
            .var("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        Some(xdg.join("go/env"))
    }

    fn config(&self) -> HashMap<String, String> {
        let Some(text) = self.config_file().and_then(|p| fs::read_to_string(p).ok()) else {
            return HashMap::new();
        };
        text.lines()
            .filter_map(|l| {
                let l = l.trim();
                if l.starts_with('#') {
                    return None;
                }
                let (k, v) = l.split_once('=')?;
                Some((k.trim().to_string(), v.trim().trim_matches('"').to_string()))
            })
            .collect()
    }

    /// goenv's root: $GOENV_ROOT, else ~/.goenv.
    fn goenv_root(&self) -> Option<PathBuf> {
        self.var("GOENV_ROOT")
            .map(PathBuf::from)
            .or_else(|| self.home.as_ref().map(|h| h.join(".goenv")))
    }

    /// The go version goenv selects for the user: $GOENV_VERSION, else its
    /// global version file. None without goenv or for "system".
    fn goenv_version(&self) -> Option<String> {
        let v = self.var("GOENV_VERSION").or_else(|| {
            let text = fs::read_to_string(self.goenv_root()?.join("version")).ok()?;
            text.lines().map(str::trim).find(|l| !l.is_empty()).map(str::to_string)
        })?;
        (v != "system").then_some(v)
    }

    /// GOPATH as goenv's shell integration exports it: $GOENV_GOPATH_PREFIX
    /// (default ~/go) plus the selected version, unless GOENV_DISABLE_GOPATH=1.
    /// Only an existing directory counts. An app started from the Dock does
    /// not see that export, so the files stand in for it.
    fn goenv_gopath(&self) -> Option<PathBuf> {
        if self.var("GOENV_DISABLE_GOPATH").as_deref() == Some("1") {
            return None;
        }
        let version = self.goenv_version()?;
        let prefix = self
            .var("GOENV_GOPATH_PREFIX")
            .map(PathBuf::from)
            .or_else(|| self.home.as_ref().map(|h| h.join("go")))?;
        Some(prefix.join(version)).filter(|p| p.is_dir())
    }

    /// GOROOT of goenv's selected version, when installed.
    fn goenv_goroot(&self) -> Option<PathBuf> {
        let version = self.goenv_version()?;
        Some(self.goenv_root()?.join("versions").join(version)).filter(|p| is_goroot(p))
    }

    fn setting(&self, key: &str) -> Option<String> {
        self.var(key)
            .or_else(|| self.config().get(key).cloned().filter(|v| !v.is_empty()))
    }
}

fn is_goroot(p: &Path) -> bool {
    p.join("src").join("runtime").is_dir()
}

/// Numeric version parts of "go1.23.0", "1.23" or a toolchain dir name.
fn version_of(text: &str) -> Vec<u32> {
    let t = text.trim_start_matches("go");
    t.split(|c: char| !c.is_ascii_digit())
        .take_while(|s| !s.is_empty())
        .filter_map(|s| s.parse().ok())
        .collect()
}

fn matches_want(have: &[u32], want: &[u32]) -> bool {
    !want.is_empty() && have.len() >= want.len() && have[..want.len()] == *want
}

/// Candidate GOROOTs found on disk with their versions.
fn toolchains(src: &EnvSources, modcache: Option<&Path>) -> Vec<(Vec<u32>, PathBuf)> {
    let mut out = Vec::new();
    if let Some(home) = &src.home {
        for base in [
            home.join(".goenv/versions"),
            home.join("sdk"),
            home.join(".gvm/gos"),
        ] {
            if let Ok(rd) = fs::read_dir(&base) {
                for e in rd.flatten() {
                    let p = e.path();
                    if is_goroot(&p) {
                        out.push((version_of(&e.file_name().to_string_lossy()), p));
                    }
                }
            }
        }
    }
    if let Some(mc) = modcache {
        if let Ok(rd) = fs::read_dir(mc.join("golang.org")) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if let Some(rest) = name.strip_prefix("toolchain@v0.0.1-") {
                    let p = e.path();
                    if is_goroot(&p) {
                        out.push((version_of(rest), p));
                    }
                }
            }
        }
    }
    for p in &src.system_roots {
        if is_goroot(p) {
            let v = fs::read_to_string(p.join("VERSION"))
                .map(|t| version_of(t.lines().next().unwrap_or("")))
                .unwrap_or_default();
            out.push((v, p.clone()));
        }
    }
    out
}

/// Resolve one go env key from files only.
pub fn file_go_env(key: &str, src: &EnvSources) -> Option<PathBuf> {
    match key {
        "GOPATH" => src
            .setting("GOPATH")
            .and_then(|v| v.split(':').next().map(PathBuf::from))
            .or_else(|| src.goenv_gopath())
            .or_else(|| src.home.as_ref().map(|h| h.join("go"))),
        "GOMODCACHE" => src
            .setting("GOMODCACHE")
            .map(PathBuf::from)
            .or_else(|| file_go_env("GOPATH", src).map(|g| g.join("pkg/mod")))
            .filter(|p| p.is_dir()),
        "GOROOT" => {
            if let Some(v) = src
                .setting("GOROOT")
                .map(PathBuf::from)
                .filter(|p| is_goroot(p))
            {
                return Some(v);
            }
            // The go on the user's PATH: goenv's selected version.
            if src.want_version.is_none() {
                if let Some(v) = src.goenv_goroot() {
                    return Some(v);
                }
            }
            let mc = file_go_env("GOMODCACHE", src);
            let mut found = toolchains(src, mc.as_deref());
            let want = src
                .want_version
                .as_deref()
                .map(version_of)
                .unwrap_or_default();
            if let Some((_, p)) = found.iter().find(|(v, _)| matches_want(v, &want)) {
                return Some(p.clone());
            }
            found.sort_by(|a, b| b.0.cmp(&a.0));
            found.into_iter().next().map(|(_, p)| p)
        }
        _ => src.setting(key).map(PathBuf::from),
    }
}

/// A GoEnv answering from files only (results cached per key).
pub fn file_only_env(src: EnvSources) -> GoEnv {
    let cache: std::sync::Mutex<HashMap<String, Option<PathBuf>>> =
        std::sync::Mutex::new(HashMap::new());
    Arc::new(move |key: &str| {
        let mut c = cache.lock().unwrap_or_else(|p| p.into_inner());
        c.entry(key.to_string())
            .or_insert_with(|| file_go_env(key, &src))
            .clone()
    })
}
