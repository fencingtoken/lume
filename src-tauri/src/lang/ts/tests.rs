//! Unit tests for the TypeScript scanner, module resolution and navigation.
use super::lex::{self, Tok};
use super::scan::{self, Kind, Role};

fn model(src: &str) -> scan::FileModel {
    scan::scan(src.to_string(), true, false, false)
}

fn decl_names(m: &scan::FileModel) -> Vec<String> {
    m.decls
        .iter()
        .map(|d| format!("{}:{}", d.kind.label(), d.name))
        .collect()
}

#[test]
fn lexes_templates_regex_and_jsx() {
    let src = "const a = `x${b + `y${c}`}z`; const r = /ab+c/g.test(s) / 2;\nconst el = <Foo.Bar title=\"t\" on={() => go(x)}>text {y} <b/></Foo.Bar>;";
    let lx = lex::lex(src, true);
    let idents: Vec<&str> = lx
        .tokens
        .iter()
        .filter(|t| t.kind == Tok::Ident)
        .map(|t| &src[t.start as usize..t.end as usize])
        .collect();
    assert_eq!(
        idents,
        [
            "const", "a", "b", "c", "const", "r", "test", "s", "const", "el", "Foo", "Bar",
            "title", "on", "go", "x", "y", "b", "Foo", "Bar"
        ]
    );
    assert!(lx.tokens.iter().any(|t| t.kind == Tok::Regex));
}

#[test]
fn scans_declarations_and_scopes() {
    let src = "import D, { a as b, type T } from './m';\nimport * as ns from 'pkg';\nexport function f<X>(p: X, { q, r: [s] }: Opts = {}): X { const loc = p; return loc }\nexport class C extends B implements I { private x: number = 1; constructor(public y: Y) { super() } m(z) { return this.x } static get g() { return 1 } }\ninterface I { a: string; m(): void }\ntype A = { k: number };\nenum E { One = 1, Two }\nnamespace N { export const v = 1 }\nexport const api = { go() {}, n: 1 };\nexport { f as g } from './x';\nexport * from './y';\nexport default C;";
    let m = model(src);
    let names = decl_names(&m);
    for want in [
        "import:D",
        "import:b",
        "import:T",
        "import:ns",
        "function:f",
        "type parameter:X",
        "parameter:p",
        "parameter:q",
        "parameter:s",
        "const:loc",
        "class:C",
        "property:x",
        "constructor:constructor",
        "property:y",
        "method:m",
        "getter:g",
        "interface:I",
        "type:A",
        "property:k",
        "enum:E",
        "enum member:Two",
        "namespace:N",
        "const:v",
        "const:api",
        "method:go",
        "property:n",
    ] {
        assert!(
            names.contains(&want.to_string()),
            "missing {want} in {names:?}"
        );
    }
    let names_of_exports: Vec<&str> = m.exports.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names_of_exports, ["g", "*", "default"]);
    let f = m.decls.iter().find(|d| d.name == "f").unwrap();
    assert!(f.exported);
    let c = m.decls.iter().find(|d| d.name == "C").unwrap();
    assert_eq!(c.members.len(), 5);
    let n = m.decls.iter().find(|d| d.name == "N").unwrap();
    assert_eq!(n.members.len(), 1);
    let api = m.decls.iter().find(|d| d.name == "api").unwrap();
    assert_eq!(api.members.len(), 2);
    let ri = m
        .tokens
        .iter()
        .position(|t| &src[t.start as usize..t.end as usize] == "x" && m.roles.get(0).is_some())
        .unwrap();
    let _ = ri;
    let kinds: Vec<Kind> = m.decls.iter().map(|d| d.kind).collect();
    assert!(kinds.contains(&Kind::Import));
    let this_x = (0..m.tokens.len()).rev().find(|&i| {
        &src[m.tokens[i].start as usize..m.tokens[i].end as usize] == "x"
            && m.roles[i] == Role::Member
    });
    assert!(this_x.is_some());
}

#[test]
fn scans_repo_sources_without_panicking() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src");
    let mut stack = vec![root];
    let mut files = 0;
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if matches!(p.extension().and_then(|e| e.to_str()), Some("ts" | "tsx")) {
                let text = std::fs::read_to_string(&p).unwrap();
                let m = scan::scan(text, p.extension().unwrap() == "tsx", false, false);
                assert!(!m.scopes.is_empty());
                files += 1;
            }
        }
    }
    assert!(files > 50);
}

mod nav_tests {
    use super::super::query::{definition_sync, hover_sync, outline_sync};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    pub(super) fn temp(label: &str) -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let d = std::env::temp_dir().join(format!("lume-ts-nav-{label}-{n}"));
        fs::create_dir_all(&d).unwrap();
        dunce::canonicalize(&d).unwrap()
    }

    pub(super) fn put(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    /// UTF-16 offset of the k-th occurrence of needle, plus delta.
    fn at(text: &str, needle: &str, k: usize, delta: usize) -> u32 {
        let byte = text
            .match_indices(needle)
            .nth(k)
            .unwrap_or_else(|| panic!("{needle} not found"))
            .0
            + delta;
        text[..byte].encode_utf16().count() as u32
    }

    /// Definition targets as "rel/path:line".
    pub(super) fn def(root: &Path, file: &str, needle: &str, k: usize) -> Vec<String> {
        let path = root.join(file);
        let text = fs::read_to_string(&path).unwrap();
        let r = definition_sync(
            &root.to_string_lossy(),
            &path.to_string_lossy(),
            Some(text.clone()),
            at(&text, needle, k, 0),
        );
        r.locations
            .iter()
            .map(|l| {
                // Forward slashes, so expectations read the same on Windows.
                format!(
                    "{}:{}",
                    l.path
                        .strip_prefix(&*root.to_string_lossy())
                        .unwrap_or(&l.path)
                        .replace('\\', "/")
                        .trim_start_matches('/'),
                    l.line
                )
            })
            .collect()
    }

    #[test]
    fn locals_params_blocks_and_destructuring() {
        let root = temp("scopes");
        put(&root, "a.ts", "const x = 1;\nfunction f(x: number, { y, z: [w] }: P) {\n  {\n    let x = 2;\n    use(x);\n  }\n  return x + y + w;\n}\nfor (const [k, v] of m) use(k, v);\ntry {} catch (err) { use(err) }\nuse(x);\n");
        assert_eq!(def(&root, "a.ts", "x);", 0)[..], ["a.ts:4"]);
        assert_eq!(def(&root, "a.ts", "x + y", 0)[..], ["a.ts:2"]);
        assert_eq!(def(&root, "a.ts", "y + w", 0)[..], ["a.ts:2"]);
        assert_eq!(def(&root, "a.ts", "w;", 0)[..], ["a.ts:2"]);
        assert_eq!(def(&root, "a.ts", "k, v)", 0)[..], ["a.ts:9"]);
        assert_eq!(def(&root, "a.ts", "err)", 1)[..], ["a.ts:10"]);
        assert_eq!(
            def(&root, "a.ts", "use(x);", 1).len(),
            0,
            "use is not declared"
        );
        assert_eq!(def(&root, "a.ts", "x);", 1)[..], ["a.ts:1"]);
    }

    #[test]
    fn imports_reexports_and_tsconfig_paths() {
        let root = temp("modules");
        put(&root, "tsconfig.json", "{ // base\n \"extends\": \"./tsconfig.base.json\",\n \"compilerOptions\": { \"strict\": true, },\n}");
        put(&root, "tsconfig.base.json", "{ \"compilerOptions\": { \"baseUrl\": \".\", \"paths\": { \"@/*\": [\"src/*\"], \"~lib\": [\"src/lib/index.ts\"] } } }");
        put(&root, "src/lib/core.ts", "export function core() {}\nexport default class Engine {}\nexport const VERSION = 1;\n");
        put(&root, "src/lib/index.ts", "export * from './core.js';\nexport { core as renamed, default as Engine } from './core';\nexport * as ns from './core';\n");
        put(&root, "src/app.ts", "import Engine, { VERSION } from '@/lib/core';\nimport { renamed, Engine as E2, ns } from '~lib';\nimport * as all from './lib';\nnew Engine(); VERSION; renamed(); new E2(); ns.core(); all.VERSION; all.renamed;\n");
        assert_eq!(
            def(&root, "src/app.ts", "Engine()", 0)[..],
            ["src/lib/core.ts:2"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "VERSION;", 0)[..],
            ["src/lib/core.ts:3"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "renamed()", 0)[..],
            ["src/lib/core.ts:1"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "E2()", 0)[..],
            ["src/lib/core.ts:2"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "core()", 0)[..],
            ["src/lib/core.ts:1"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "VERSION;", 1)[..],
            ["src/lib/core.ts:3"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "renamed;", 0)[..],
            ["src/lib/core.ts:1"]
        );
        assert_eq!(
            def(&root, "src/app.ts", "'~lib'", 0)[..],
            ["src/lib/index.ts:1"]
        );
    }

    #[test]
    fn packages_exports_types_and_workspaces() {
        let root = temp("packages");
        put(
            &root,
            "package.json",
            "{ \"name\": \"root\", \"workspaces\": [\"packages/*\"] }",
        );
        put(&root, "node_modules/cond/package.json", "{ \"name\": \"cond\", \"exports\": { \".\": { \"import\": { \"types\": \"./dist/index.d.mts\", \"default\": \"./dist/index.mjs\" }, \"default\": \"./dist/index.js\" }, \"./sub/*\": { \"types\": \"./types/*.d.ts\" } } }");
        put(
            &root,
            "node_modules/cond/dist/index.d.mts",
            "export declare function fromExports(): void;\n",
        );
        put(
            &root,
            "node_modules/cond/types/deep.d.ts",
            "export interface Deep { field: string }\n",
        );
        put(
            &root,
            "node_modules/plain/package.json",
            "{ \"main\": \"lib/main.js\" }",
        );
        put(
            &root,
            "node_modules/plain/lib/main.d.ts",
            "declare namespace Plain { function hook(): void; }\nexport = Plain;\n",
        );
        put(
            &root,
            "node_modules/untyped/package.json",
            "{ \"main\": \"index.js\" }",
        );
        put(
            &root,
            "node_modules/untyped/index.js",
            "module.exports = {};\n",
        );
        put(
            &root,
            "node_modules/@types/untyped/index.d.ts",
            "export declare const fromAtTypes: number;\n",
        );
        put(
            &root,
            "packages/shared/package.json",
            "{ \"name\": \"@me/shared\", \"types\": \"src/index.ts\" }",
        );
        put(
            &root,
            "packages/shared/src/index.ts",
            "export const shared = 1;\n",
        );
        put(&root, "src/use.ts", "import { fromExports } from 'cond';\nimport type { Deep } from 'cond/sub/deep';\nimport { hook } from 'plain';\nimport { fromAtTypes } from 'untyped';\nimport { shared } from '@me/shared';\nfromExports(); let d: Deep; d.field; hook(); fromAtTypes; shared;\n");
        assert_eq!(
            def(&root, "src/use.ts", "fromExports()", 0)[..],
            ["node_modules/cond/dist/index.d.mts:1"]
        );
        assert_eq!(
            def(&root, "src/use.ts", "field;", 0)[..],
            ["node_modules/cond/types/deep.d.ts:1"]
        );
        assert_eq!(
            def(&root, "src/use.ts", "hook()", 0)[..],
            ["node_modules/plain/lib/main.d.ts:1"]
        );
        assert_eq!(
            def(&root, "src/use.ts", "fromAtTypes;", 0)[..],
            ["node_modules/@types/untyped/index.d.ts:1"]
        );
        assert_eq!(
            def(&root, "src/use.ts", "shared;", 0)[..],
            ["packages/shared/src/index.ts:1"]
        );
    }

    #[test]
    fn members_on_explicit_receivers_only() {
        let root = temp("members");
        put(&root, "shapes.ts", "export class Base { area(): number { return 0 } static make(): Base { return new Base() } }\nexport class Square extends Base {\n  constructor(private side: number) { super() }\n  grow() { return this.side + this.area() }\n}\nexport interface Opts { size: number; nested: { deep: boolean } }\nexport namespace Geo { export const PI = 3; }\n");
        put(&root, "use.ts", "import { Square, Base, Opts, Geo } from './shapes';\nconst s = new Square(2);\nconst o: Opts = load();\nfunction f(p: Square, q) { p.grow(); q.grow(); }\ns.area(); o.size; o.nested.deep; Base.make().area(); Geo.PI;\nconst api = { run() {}, sub: { go() {} } };\napi.run(); api.sub.go();\n");
        assert_eq!(def(&root, "shapes.ts", "side +", 0)[..], ["shapes.ts:3"]);
        assert_eq!(def(&root, "shapes.ts", "area()", 1)[..], ["shapes.ts:1"]);
        assert_eq!(def(&root, "use.ts", "grow(); q", 0)[..], ["shapes.ts:4"]);
        assert!(
            def(&root, "use.ts", "grow(); }", 0).is_empty(),
            "untyped receiver"
        );
        assert_eq!(def(&root, "use.ts", "area();", 0)[..], ["shapes.ts:1"]);
        assert_eq!(def(&root, "use.ts", "size;", 0)[..], ["shapes.ts:6"]);
        assert_eq!(def(&root, "use.ts", "deep;", 0)[..], ["shapes.ts:6"]);
        assert_eq!(def(&root, "use.ts", "make()", 0)[..], ["shapes.ts:1"]);
        assert_eq!(def(&root, "use.ts", "area(); Geo", 0)[..], ["shapes.ts:1"]);
        assert_eq!(def(&root, "use.ts", "PI;", 0)[..], ["shapes.ts:7"]);
        assert_eq!(def(&root, "use.ts", "run();", 0)[..], ["use.ts:6"]);
        assert_eq!(def(&root, "use.ts", "go();", 0)[..], ["use.ts:6"]);
    }

    #[test]
    fn jsx_components_attributes_and_commonjs() {
        let root = temp("jsx");
        put(&root, "Button.tsx", "export interface ButtonProps { label: string }\nexport function Button({ label }: ButtonProps) { return <b>{label}</b> }\nexport const UI = { Icon: () => null };\n");
        put(&root, "App.tsx", "import { Button, UI } from './Button';\nexport const App = () => (\n  <div>\n    <Button label=\"x\" />\n    <UI.Icon />\n  </div>\n);\n");
        assert_eq!(
            def(&root, "App.tsx", "Button label", 0)[..],
            ["Button.tsx:2"]
        );
        assert_eq!(def(&root, "App.tsx", "label=", 0)[..], ["Button.tsx:1"]);
        assert_eq!(def(&root, "App.tsx", "Icon", 0)[..], ["Button.tsx:3"]);
        put(
            &root,
            "lib.cjs",
            "function helper() {}\nexports.helper = helper;\nmodule.exports.other = 2;\n",
        );
        put(&root, "main.js", "const { helper } = require('./lib.cjs');\nconst lib = require('./lib.cjs');\nhelper(); lib.other;\n");
        assert_eq!(def(&root, "main.js", "helper()", 0)[..], ["lib.cjs:2"]);
        assert_eq!(def(&root, "main.js", "other;", 0)[..], ["lib.cjs:3"]);
    }

    #[test]
    fn hover_overlay_outline_and_utf16_columns() {
        let root = temp("hover");
        put(&root, "doc.ts", "/**\n * Adds two numbers.\n * @param a first\n */\nexport function add(a: number, b: number): number { return a + b }\n");
        put(
            &root,
            "use.ts",
            "import { add } from './doc';\nadd(1, 2);\n",
        );
        let use_path = root.join("use.ts");
        let h = hover_sync(
            &root.to_string_lossy(),
            &use_path.to_string_lossy(),
            None,
            30,
        )
        .unwrap();
        assert_eq!(h.signature, "function add(a: number, b: number): number");
        assert_eq!(h.doc.as_deref(), Some("Adds two numbers.\n@param a first"));
        // Unsaved text overlays the file on disk.
        let text = "const 名前 = 1;\nconst x = 名前;\n";
        let r = definition_sync(
            &root.to_string_lossy(),
            &use_path.to_string_lossy(),
            Some(text.into()),
            26,
        );
        let l = &r.locations[0];
        assert_eq!((l.line, l.column, l.column_utf16), (1, 7, 7));
        let emoji = "const 😀 = 1, after = 2;\nafter;\n";
        let r = definition_sync(
            &root.to_string_lossy(),
            &use_path.to_string_lossy(),
            Some(emoji.into()),
            emoji.encode_utf16().count() as u32 - 4,
        );
        let l = &r.locations[0];
        assert_eq!((l.line, l.column, l.column_utf16), (1, 14, 15));
        let outline = outline_sync("x.ts", "export class A { m() {} p = 1 }\ninterface I { f: string }\nenum E { X }\nnamespace N { export function g() {} }\nexport const api = { run() {} };\nfunction local() { const hidden = 1 }\n".into());
        let got: Vec<String> = outline
            .iter()
            .map(|s| format!("{}:{}:{}", s.name, s.kind, s.depth))
            .collect();
        assert_eq!(
            got,
            [
                "A:class:0",
                "m:method:1",
                "p:field:1",
                "I:interface:0",
                "f:field:1",
                "E:enum:0",
                "X:field:1",
                "N:module:0",
                "g:function:1",
                "api:constant:0",
                "run:method:1",
                "local:function:0"
            ]
        );
    }

    #[test]
    fn edits_on_disk_invalidate_cached_models() {
        let root = temp("invalidate");
        put(&root, "dep.ts", "export const value = 1;\n");
        put(&root, "use.ts", "import { value } from './dep';\nvalue;\n");
        assert_eq!(def(&root, "use.ts", "value;", 0)[..], ["dep.ts:1"]);
        put(
            &root,
            "dep.ts",
            "// moved down\n\nexport const value = 1;\n",
        );
        assert_eq!(def(&root, "use.ts", "value;", 0)[..], ["dep.ts:3"]);
    }

    #[test]
    fn global_index_stays_until_inputs_change_and_primes() {
        use super::super::query::prime_sync;
        let root = temp("globals");
        put(&root, "types/env.d.ts", "declare const BUILD_ID: string;\n");
        put(&root, "src/a.ts", "export const x = BUILD_ID;\n");
        assert!(prime_sync(&root.to_string_lossy()), "first prime builds");
        assert!(!prime_sync(&root.to_string_lossy()), "fresh index is kept");
        assert_eq!(
            def(&root, "src/a.ts", "BUILD_ID", 0)[..],
            ["types/env.d.ts:1"]
        );
        // Edit the global file and add another; both are seen after the recheck interval.
        put(
            &root,
            "types/env.d.ts",
            "// moved\n\ndeclare const BUILD_ID: string;\n",
        );
        put(
            &root,
            "types/more.d.ts",
            "declare function later(): void;\n",
        );
        put(&root, "src/a.ts", "export const x = BUILD_ID; later();\n");
        std::thread::sleep(std::time::Duration::from_millis(2100));
        assert_eq!(
            def(&root, "src/a.ts", "BUILD_ID", 0)[..],
            ["types/env.d.ts:3"]
        );
        assert_eq!(
            def(&root, "src/a.ts", "later", 0)[..],
            ["types/more.d.ts:1"]
        );
    }

    #[test]
    fn pick_and_omit_filter_members() {
        let root = temp("mapped");
        put(
            &root,
            "shapes.ts",
            "export interface User { id: string;\n name: string;\n age: number }\nexport type Summary = Pick<User, 'id' | 'name'>;\nexport type WithoutAge = Omit<User, 'age'>;\nexport interface Picked extends Pick<User, \"id\" | \"age\"> { extra: boolean }\n",
        );
        put(
            &root,
            "use.ts",
            "import { Summary, WithoutAge, Picked } from './shapes';\nlet s: Summary;\ns.id; s.name; s.age;\nlet o: WithoutAge;\no.id; o.age;\nfunction f(p: Pick<Summary, 'name'>) {\n  p.name;\n  p.id;\n}\nlet i: Picked;\ni.id; i.extra; i.name; // end\n",
        );
        assert_eq!(def(&root, "use.ts", "id; s.name", 0)[..], ["shapes.ts:1"]);
        assert_eq!(def(&root, "use.ts", "name; s.age", 0)[..], ["shapes.ts:2"]);
        assert!(def(&root, "use.ts", "age;\nlet o", 0).is_empty());
        assert_eq!(def(&root, "use.ts", "id; o.age", 0)[..], ["shapes.ts:1"]);
        assert!(def(&root, "use.ts", "age;\nfunction", 0).is_empty());
        assert_eq!(def(&root, "use.ts", "name;\n  p.id", 0)[..], ["shapes.ts:2"]);
        assert!(def(&root, "use.ts", "id;\n}", 0).is_empty());
        assert_eq!(def(&root, "use.ts", "id; i.extra", 0)[..], ["shapes.ts:1"]);
        assert_eq!(def(&root, "use.ts", "extra; i.name", 0)[..], ["shapes.ts:6"]);
        assert!(def(&root, "use.ts", "name; // end", 0).is_empty());
    }

    #[test]
    fn umd_export_as_namespace_types_and_values() {
        let root = temp("umd");
        put(
            &root,
            "node_modules/@types/react/index.d.ts",
            "export = React;\nexport as namespace React;\ndeclare namespace React {\n  interface SyntheticEvent<T = Element> { preventDefault(): void }\n  interface KeyboardEvent<T = Element> extends SyntheticEvent<T> { key: string }\n  interface RefObject<T> { current: T | null }\n  const StrictMode: unique symbol;\n}\n",
        );
        put(
            &root,
            "use.ts",
            "let e: React.KeyboardEvent<HTMLElement>;\ne.preventDefault();\nlet r: React.RefObject<number>;\nr.current;\nconst s = React.StrictMode;\n",
        );
        assert_eq!(
            def(&root, "use.ts", "preventDefault();", 0)[..],
            ["node_modules/@types/react/index.d.ts:4"]
        );
        assert_eq!(
            def(&root, "use.ts", "current;", 0)[..],
            ["node_modules/@types/react/index.d.ts:6"]
        );
        assert_eq!(
            def(&root, "use.ts", "StrictMode;", 0)[..],
            ["node_modules/@types/react/index.d.ts:7"]
        );
    }
}
