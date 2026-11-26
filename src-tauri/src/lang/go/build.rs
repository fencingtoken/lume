//! Build constraints without the go command: go/build's file name rules
//! (*_GOOS, *_GOARCH) and //go:build expressions, judged for one GOOS/GOARCH
//! with the tags of a default build.

/// Whether a file takes part in a build for goos/goarch, judged by its name
/// (go/build file name rules) and its //go:build expression.
pub fn matches_platform(
    file_name: &str,
    build_constraint: Option<&str>,
    goos: &str,
    goarch: &str,
) -> bool {
    file_name_matches(file_name, goos, goarch)
        && build_constraint.map_or(true, |expression| {
            // An expression that does not parse excludes nothing.
            eval_constraint(expression, goos, goarch).unwrap_or(true)
        })
}

/// GOOS and GOARCH from the environment, else the host platform in Go terms.
pub fn current_goos_goarch() -> (String, String) {
    let env = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    let goos = env("GOOS").unwrap_or_else(|| go_os_name(std::env::consts::OS).to_string());
    let goarch = env("GOARCH").unwrap_or_else(|| go_arch_name(std::env::consts::ARCH).to_string());
    (goos, goarch)
}

fn go_os_name(os: &str) -> &str {
    match os {
        "macos" => "darwin",
        "wasi" => "wasip1",
        other => other,
    }
}

fn go_arch_name(arch: &str) -> &str {
    let little = cfg!(target_endian = "little");
    match arch {
        "x86" => "386",
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "loongarch64" => "loong64",
        "powerpc" => "ppc",
        "powerpc64" if little => "ppc64le",
        "powerpc64" => "ppc64",
        "mips" if little => "mipsle",
        "mips64" if little => "mips64le",
        "wasm32" | "wasm64" => "wasm",
        other => other,
    }
}

/// go/build knownOS and knownArch: only these name suffixes constrain a file.
const KNOWN_OS: &[&str] = &[
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "js",
    "linux",
    "nacl",
    "netbsd",
    "openbsd",
    "plan9",
    "solaris",
    "wasip1",
    "windows",
    "zos",
];
const KNOWN_ARCH: &[&str] = &[
    "386",
    "amd64",
    "amd64p32",
    "arm",
    "armbe",
    "arm64",
    "arm64be",
    "loong64",
    "mips",
    "mipsle",
    "mips64",
    "mips64le",
    "mips64p32",
    "mips64p32le",
    "ppc",
    "ppc64",
    "ppc64le",
    "riscv",
    "riscv64",
    "s390",
    "s390x",
    "sparc",
    "sparc64",
    "wasm",
];
/// GOOS values satisfying the unix build tag.
const UNIX_OS: &[&str] = &[
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "linux",
    "netbsd",
    "openbsd",
    "solaris",
];

/// go/build goodOSArchFile: *_GOOS, *_GOARCH and *_GOOS_GOARCH suffixes
/// (before an optional _test) restrict a file; the part before the first _
/// never does.
fn file_name_matches(file_name: &str, goos: &str, goarch: &str) -> bool {
    let name = file_name.rsplit('/').next().unwrap_or(file_name);
    let name = name.split('.').next().unwrap_or(name);
    let Some(underscore) = name.find('_') else {
        return true;
    };
    let mut parts: Vec<&str> = name[underscore..].split('_').collect();
    if parts.last() == Some(&"test") {
        parts.pop();
    }
    let count = parts.len();
    if count >= 2 && KNOWN_OS.contains(&parts[count - 2]) && KNOWN_ARCH.contains(&parts[count - 1])
    {
        return tag_matches(parts[count - 2], goos, goarch) && parts[count - 1] == goarch;
    }
    match parts.last() {
        Some(last) if KNOWN_OS.contains(last) || KNOWN_ARCH.contains(last) => {
            tag_matches(last, goos, goarch)
        }
        _ => true,
    }
}

/// Build tags of a default build: GOOS (android also builds linux files,
/// illumos solaris files, ios darwin files), GOARCH, unix, the gc compiler,
/// cgo and every go1.N release tag. Custom tags such as ignore never match.
fn tag_matches(tag: &str, goos: &str, goarch: &str) -> bool {
    let implied = matches!(
        (goos, tag),
        ("android", "linux") | ("illumos", "solaris") | ("ios", "darwin")
    );
    let release = tag.strip_prefix("go1.").map_or(false, |minor| {
        !minor.is_empty() && minor.bytes().all(|byte| byte.is_ascii_digit())
    });
    tag == goos
        || tag == goarch
        || implied
        || release
        || matches!(tag, "gc" | "cgo")
        || (tag == "unix" && UNIX_OS.contains(&goos))
}

/// Evaluate a //go:build expression (||, &&, !, parentheses, tags). None
/// when it does not parse.
fn eval_constraint(expression: &str, goos: &str, goarch: &str) -> Option<bool> {
    let mut tokens = Vec::new();
    let mut rest = expression.trim();
    while !rest.is_empty() {
        let len = if rest.starts_with("&&") || rest.starts_with("||") {
            2
        } else if rest.starts_with(|ch: char| matches!(ch, '!' | '(' | ')')) {
            1
        } else {
            rest.find(|ch: char| !(ch.is_alphanumeric() || ch == '_' || ch == '.'))
                .unwrap_or(rest.len())
        };
        if len == 0 {
            return None;
        }
        tokens.push(&rest[..len]);
        rest = rest[len..].trim_start();
    }
    let mut parser = ConstraintParser {
        tokens: &tokens,
        pos: 0,
        depth: 0,
        goos,
        goarch,
    };
    let value = parser.or()?;
    (parser.pos == tokens.len()).then_some(value)
}

struct ConstraintParser<'a> {
    tokens: &'a [&'a str],
    pos: usize,
    /// Nesting guard: a pathological line must not overflow the stack.
    depth: u32,
    goos: &'a str,
    goarch: &'a str,
}

impl ConstraintParser<'_> {
    fn or(&mut self) -> Option<bool> {
        let mut value = self.and()?;
        while self.eat("||") {
            value |= self.and()?;
        }
        Some(value)
    }

    fn and(&mut self) -> Option<bool> {
        let mut value = self.unary()?;
        while self.eat("&&") {
            value &= self.unary()?;
        }
        Some(value)
    }

    fn unary(&mut self) -> Option<bool> {
        self.depth += 1;
        if self.depth > 64 {
            return None;
        }
        let value = if self.eat("!") {
            self.unary().map(|value| !value)
        } else if self.eat("(") {
            let value = self.or()?;
            self.eat(")").then_some(value)
        } else {
            let tag = *self.tokens.get(self.pos)?;
            if matches!(tag, "&&" | "||" | "!" | "(" | ")") {
                return None;
            }
            self.pos += 1;
            Some(tag_matches(tag, self.goos, self.goarch))
        };
        self.depth -= 1;
        value
    }

    fn eat(&mut self, token: &str) -> bool {
        let matched = self.tokens.get(self.pos) == Some(&token);
        if matched {
            self.pos += 1;
        }
        matched
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_file_names_like_go_build() {
        let on = |name: &str, goos: &str, goarch: &str| matches_platform(name, None, goos, goarch);
        assert!(on("server.go", "darwin", "arm64"));
        assert!(on("linux.go", "darwin", "arm64"));
        assert!(on("x_darwin.go", "darwin", "arm64"));
        assert!(!on("x_linux.go", "darwin", "arm64"));
        assert!(on("x_arm64.go", "darwin", "arm64"));
        assert!(!on("x_amd64.go", "darwin", "arm64"));
        assert!(on("x_darwin_arm64_test.go", "darwin", "arm64"));
        assert!(!on("x_linux_arm64.go", "darwin", "arm64"));
        assert!(on("x_darwin.go", "ios", "arm64"));
        assert!(on("x_linux.go", "android", "arm64"));
        assert!(on("x_unix.go", "windows", "amd64"));
        assert!(on("zsyscall_darwin_arm64.s.go", "darwin", "arm64"));
    }

    #[test]
    fn evaluates_build_constraints() {
        let on = |expression: &str| matches_platform("x.go", Some(expression), "darwin", "arm64");
        assert!(on("darwin"));
        assert!(on("unix && arm64"));
        assert!(!on("linux || windows"));
        assert!(on("!windows"));
        assert!(on("(linux || darwin) && !386"));
        assert!(!on("ignore"));
        assert!(!on("purego"));
        assert!(on("!purego"));
        assert!(on("go1.21"));
        assert!(on("gc && cgo"));
        assert!(on("linux ||"));
        assert!(!matches_platform("x.go", Some("unix"), "windows", "amd64"));
    }
}
