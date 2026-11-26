# Java navigation benchmark

Measures how often Lume's native Java navigation (src-tauri/src/lang/java)
lands where javac says it should.

The JDK is an offline oracle only, the way gopls is for Go
(scripts/dev/go-eval/gen-truth.mjs) and tsc is for TypeScript
(scripts/dev/ts-eval/gen-cases.mjs). TruthGen.java runs on a developer
machine by hand and its JSON output is committed. Nothing else uses a JDK:
not the app, not unit tests, not cargo test and not the runner below. The
runner never spawns a process.

| Path | What |
|---|---|
| tests/java-eval/cases.json | Truth for tuning, seed 7, up to 30 sites per category |
| tests/java-eval/holdout.json | Truth for acceptance, same run, disjoint from cases.json |
| tests/java-eval/corpora.json | Corpus repositories, pinned commits and source roots |
| tests/java-eval/private/ | Corpus checkouts (git-ignored) |
| scripts/dev/java-eval/TruthGen.java | Offline generator (JDK compiler API, single-file program) |
| src-tauri/src/lang/java/eval.rs | Runner (ignored cargo test, reads only JSON and sources) |

## JDK

One Eclipse Temurin JDK 21 for macOS aarch64, unpacked from the .tar.gz
(no .pkg, nothing under /Library or /usr) into
~/.cache/lume-dev/jdk-21/ (about 345 MB). No jdtls, Maven, Gradle or
libraries. To install it again:

    mkdir -p ~/.cache/lume-dev/jdk-21
    curl -fL -o /tmp/jdk21.tar.gz \
      https://api.adoptium.net/v3/binary/latest/21/ga/mac/aarch64/jdk/hotspot/normal/eclipse
    tar -xzf /tmp/jdk21.tar.gz -C ~/.cache/lume-dev/jdk-21 --strip-components 1
    rm /tmp/jdk21.tar.gz

The java binary is ~/.cache/lume-dev/jdk-21/Contents/Home/bin/java.

## Corpora

jsoup (src/main/java, src/test/java) and gson (gson/src/main/java,
gson/src/test/java), shallow clones at the commits in corpora.json, about
5 MB and 4 MB. The test trees are included because they hold the only
wildcard imports (jsoup) and records (gson). JUnit, Truth, jspecify, Netty
and Error Prone are not downloaded: javac reports about 100 errors for
them and sites that do not resolve are skipped.

    cd tests/java-eval/private
    for p in jsoup:https://github.com/jhy/jsoup.git gson:https://github.com/google/gson.git; do
      name=${p%%:*}; url=${p#*:}
      commit=$(python3 -c "import json;print(json.load(open('../corpora.json'))['$name']['commit'])")
      git init -q $name && git -C $name fetch -q --depth 1 $url $commit && git -C $name checkout -q FETCH_HEAD
    done

## Regenerating truth

From the repo root (about 90 s):

    ~/.cache/lume-dev/jdk-21/Contents/Home/bin/java scripts/dev/java-eval/TruthGen.java

Options: --per N (30), --seed N (7), --external-per N (10), --out DIR
(tests/java-eval), --repo DIR (.), then source roots relative to the repo.
One run writes both files: each category is shuffled with the seed, at most
three sites per file are taken first, the first half goes to cases.json and
the second to holdout.json.

TruthGen parses and attributes every .java file under the roots (except
module-info.java) with JavacTask (-proc:none, no classpath,
-XDshould-stop.ifError=FLOW so attribution continues past missing
libraries). For every identifier, member select and `new` expression it
asks com.sun.source.util.Trees for the element and that element's
declaration, then records the use site (file, line, column, UTF-16 offset)
and the position of the declared name. Implicit record accessors map to the
record component; implicit and default constructors map to the class name.

Categories (one per site, first match wins): record, enum-constant,
annotation, constructor (new X(...)), then for method calls member-super,
generic-method, overload (two or more same-named methods in the declaring
type, told apart by argument count), static-import, inherited-member,
member-unqualified, member-this, member-chain, member-typed (receiver is a
type or an explicitly typed variable); fields go to static-import,
inherited-member or field; then local, param, nested-class, import-class,
same-package-class and import-wildcard. A site whose declaration is in the
JDK carries "external": true and a "symbol" (for example
java.lang.String#equals/1) instead of a truth location; java-lang
(implicitly imported types) only exists as external.

## Running

    cargo test --manifest-path src-tauri/Cargo.toml --lib lang::java::eval -- --ignored --nocapture

Each site is queried with the corpus project (tests/java-eval/private/jsoup
or .../gson) as the workspace. exact = the first location is on a truth
line and not flagged approximate; hit = any location is on a truth line.
External sites go in a separate table (how often anything was returned) and
do not count toward the main score. Sites whose identifier moved since
generation are skipped as stale. Per-site failures go to
/tmp/java-eval/java-eval-failures-*.txt; JAVA_EVAL_FAILURES=1 prints them.

## Removing everything

    rm -rf ~/.cache/lume-dev/jdk-21 tests/java-eval/private
