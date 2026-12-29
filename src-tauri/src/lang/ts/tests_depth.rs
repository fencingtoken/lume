//! Unit tests for the deeper TypeScript navigation features: component props,
//! inferred return types, control-flow narrowing, unions and Record.

use super::query::{definition_sync, hover_sync};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp(label: &str) -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let d = std::env::temp_dir().join(format!("lume-ts-depth-{label}-{n}"));
    fs::create_dir_all(&d).unwrap();
    dunce::canonicalize(&d).unwrap()
}

fn put(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

fn at(text: &str, needle: &str, k: usize) -> u32 {
    let byte = text
        .match_indices(needle)
        .nth(k)
        .unwrap_or_else(|| panic!("{needle} not found"))
        .0;
    text[..byte].encode_utf16().count() as u32
}

fn def(root: &Path, file: &str, needle: &str, k: usize) -> Vec<String> {
    def_at(root, file, needle, k, 0)
}

fn def_at(root: &Path, file: &str, needle: &str, k: usize, delta: usize) -> Vec<String> {
    let path = root.join(file);
    let text = fs::read_to_string(&path).unwrap();
    let byte = text
        .match_indices(needle)
        .nth(k)
        .unwrap_or_else(|| panic!("{needle} not found"))
        .0
        + delta;
    let r = definition_sync(
        &root.to_string_lossy(),
        &path.to_string_lossy(),
        Some(text.clone()),
        text[..byte].encode_utf16().count() as u32,
    );
    r.locations
        .iter()
        .map(|l| {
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
fn component_props_forward_ref_fc_and_jsx_attributes() {
    let root = temp("component-props");
    put(
        &root,
        "react.ts",
        r#"export function forwardRef<T, P = {}>(render: (props: P, ref: T) => any): any { return render as any; }
export interface FunctionComponent<P = {}> { (props: P): any; }
export type FC<P = {}> = FunctionComponent<P>;
"#,
    );
    put(
        &root,
        "Widget.tsx",
        r#"import { forwardRef, forwardRef as fr, type FC, type FC as F, type FunctionComponent } from "./react";

export interface WidgetProps {
  trailing?: string;
  label: string;
  icon?: { name: string };
}

export const Widget = forwardRef<HTMLDivElement, WidgetProps>(function Widget(
  { trailing, label: renamedLabel, ...rest },
  ref,
) {
  const a = trailing;
  const b = renamedLabel;
  return <div>{a}{b}{rest.label}</div>;
});

export const ArrowWidget = forwardRef<HTMLDivElement, WidgetProps>((props, ref) => {
  const a = props.trailing;
  return <div>{a}</div>;
});

export const FCWidget: FC<WidgetProps> = ({ trailing, label }) => {
  const a = trailing;
  return <div>{a}{label}</div>;
};

export const FnWidget: FunctionComponent<WidgetProps> = (props) => {
  const a = props.trailing;
  return <div>{a}</div>;
};

export const AliasWidget: FC<WidgetProps> = (props) => <div>{props.label}</div>;

export const ClassWidget = forwardRef<HTMLDivElement, WidgetProps>(function ClassWidget({ icon }, ref) {
  const a = icon;
  return <div ref={ref}>{a}</div>;
});

export const ReactFCWidget: React.FC<WidgetProps> = (props) => <div>{props.trailing}</div>;

export const AliasedFC: F<WidgetProps> = (props) => <div>{props.trailing}</div>;

export const AliasedForwardRef = fr<HTMLDivElement, WidgetProps>(function AliasedForwardRef({ trailing }, ref) {
  const a = trailing;
  return <div ref={ref}>{a}</div>;
});

export const WithChildren: FC<PropsWithChildren<WidgetProps>> = (props) => <div>{props.trailing}</div>;

export class ClassComponent extends React.Component<WidgetProps> { render() { return <div />; } }
"#,
    );
    put(
        &root,
        "App.tsx",
        r#"import { Widget, ArrowWidget, FCWidget, FnWidget, AliasWidget, ClassWidget, ReactFCWidget, AliasedFC, AliasedForwardRef, WithChildren, ClassComponent } from "./Widget";
export const App = () => (
  <div>
    <Widget trailing="a" label="b" />
    <ArrowWidget trailing="c" label="d" />
    <FCWidget trailing="e" label="f" />
    <FnWidget trailing="g" label="h" />
    <AliasWidget trailing="i" label="j" />
    <ClassWidget trailing="k" icon={icon} />
    <ReactFCWidget trailing="l" label="m" />
    <AliasedFC trailing="n" label="o" />
    <AliasedForwardRef trailing="p" label="q" />
    <WithChildren trailing="r" label="s" />
    <ClassComponent trailing="t" label="u" />
  </div>
);
"#,
    );
    for k in 0..11 {
        assert_eq!(
            def(&root, "App.tsx", "trailing=", k)[..],
            ["Widget.tsx:4"],
            "trailing attribute {k}"
        );
    }
    assert_eq!(def(&root, "App.tsx", "icon={", 0)[..], ["Widget.tsx:6"]);
    assert_eq!(
        def_at(&root, "Widget.tsx", "const a = trailing;", 0, 10)[..],
        ["Widget.tsx:10"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "const a = trailing;", 1, 10)[..],
        ["Widget.tsx:23"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "const b = renamedLabel;", 0, 10)[..],
        ["Widget.tsx:10"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "const a = props.trailing;", 0, 16)[..],
        ["Widget.tsx:4"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "const a = props.trailing;", 1, 16)[..],
        ["Widget.tsx:4"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "props.label", 0, 6)[..],
        ["Widget.tsx:5"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "const a = icon;", 0, 10)[..],
        ["Widget.tsx:35"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "props.trailing", 2, 6)[..],
        ["Widget.tsx:4"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "props.trailing", 3, 6)[..],
        ["Widget.tsx:4"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "const a = trailing;", 2, 10)[..],
        ["Widget.tsx:44"]
    );
    assert_eq!(
        def_at(&root, "Widget.tsx", "props.trailing", 4, 6)[..],
        ["Widget.tsx:4"]
    );
}

#[test]
fn infers_unannotated_function_and_arrow_return_types() {
    let root = temp("returns");
    put(
        &root,
        "shapes.ts",
        r#"export class Box { value = 1; get(): number { return this.value } }
export class Other { other() {} }
export const source = new Box();
export const holder = { inner: new Box() };
export function make() { return new Box() }
export function alias() { return source }
export function viaCall() { return make() }
export function getInner() { return holder.inner }
export function branch(flag: boolean) { if (flag) return new Box(); return new Other(); }
export function cond(flag: boolean) { return flag ? new Box() : new Other(); }
export function none() { return; }
export function fnValue() { return () => new Box(); }
export async function asyncMake() { return new Box(); }
export class Factory { build() { return new Box() } }
export const arrowMake = () => new Box();
export const arrowBlock = () => { return new Box(); };
export const arrowAnnotated = (): Other => new Other();
export function cycleA() { return cycleB() }
export function cycleB() { return cycleA() }
export const fnExpr = function () { return new Box(); };
export const api = { make: () => new Box() };
export class Holder { get box() { return new Box(); } }
export type Made = ReturnType<typeof make>;
export type MadeFromArrow = ReturnType<typeof arrowMake>;
export function fromReturnType(r: ReturnType<typeof make>, q: MadeFromArrow) {
  r.value;
  q.value;
}
export function fromAlias(v: Made) {
  return v.value;
}
"#,
    );
    put(
        &root,
        "use.ts",
        r#"import { Box, Other, make, alias, viaCall, getInner, branch, cond, none, fnValue, asyncMake, Factory, arrowMake, arrowBlock, arrowAnnotated, cycleA, fnExpr, api, Holder } from "./shapes";
const f = new Factory();
make().value;
alias().value;
viaCall().value;
getInner().value;
branch(true).other();
branch(true).value;
cond(true).value;
none().value;
fnValue().value;
asyncMake().value;
f.build().value;
arrowMake().value;
arrowBlock().value;
arrowAnnotated().other();
cycleA().value;
const h = new Holder();
fnExpr().value;
api.make().value;
h.box.value;
"#,
    );
    let want: Vec<Vec<&str>> = vec![
        vec!["shapes.ts:1"], // make()
        vec!["shapes.ts:1"], // alias()
        vec!["shapes.ts:1"], // viaCall()
        vec!["shapes.ts:1"], // getInner()
        vec!["shapes.ts:1"], // branch().value
        vec![],              // cond(): conditional return is not guessed
        vec![],              // none(): no return expression
        vec![],              // fnValue(): a function value is not its result
        vec![],              // async function is left alone
        vec!["shapes.ts:1"], // f.build()
        vec!["shapes.ts:1"], // arrowMake()
        vec!["shapes.ts:1"], // arrowBlock()
        vec![],              // cycle stops at the depth limit
        vec!["shapes.ts:1"], // fnExpr()
        vec!["shapes.ts:1"], // api.make()
        vec!["shapes.ts:1"], // getter h.box
    ];
    for (k, expected) in want.iter().enumerate() {
        assert_eq!(
            def(&root, "use.ts", "value;", k)[..],
            expected[..],
            "value; occurrence {k}"
        );
    }
    assert_eq!(
        def(&root, "use.ts", "other();", 0)[..],
        ["shapes.ts:2"],
        "branch() union picks the branch that has the member"
    );
    assert_eq!(
        def(&root, "use.ts", "other();", 1)[..],
        ["shapes.ts:2"]
    );
    assert_eq!(def_at(&root, "shapes.ts", "r.value;", 0, 2)[..], ["shapes.ts:1"]);
    assert_eq!(def_at(&root, "shapes.ts", "q.value;", 0, 2)[..], ["shapes.ts:1"]);
    assert_eq!(def_at(&root, "shapes.ts", "v.value;", 0, 2)[..], ["shapes.ts:1"]);
}

#[test]
fn narrows_control_flow_and_reads_union_members() {
    let root = temp("narrow");
    put(
        &root,
        "globals.d.ts",
        r#"declare interface String { length: number }
declare interface Number { toFixed(): string }
declare interface EventTarget { id: string }
declare interface Element extends EventTarget { closest(selector: string): Element | null }
"#,
    );
    put(
        &root,
        "hover.ts",
        r#"export function isInCard(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".code-hover") !== null;
}
"#,
    );
    put(
        &root,
        "types.ts",
        r#"export class Base { id = 1; }
export class A extends Base { onlyA() {} shared() {} }
export class B extends Base { onlyB() {} }
export function untyped(x) {
  if (typeof x === "string") {
    return x.length;
  }
  if (typeof x === "number") {
    return x.toFixed();
  }
  if (x instanceof A) {
    return x.onlyA();
  }
  return null;
}
export function narrowed(target: Base | null) {
  if (target instanceof A) {
    target.onlyA();
  }
  if (target != null && target instanceof A) {
    target.shared();
  }
  const c = target instanceof A && target.onlyA();
  const d = target instanceof A ? target.onlyA() : null;
  while (target instanceof A) target.onlyA();
  if (target instanceof A) target.onlyA();
  if ((target instanceof A)) { target.onlyA(); }
  return null;
}
export function truthy(x: A | null | undefined) {
  if (x) { x.onlyA(); }
  if (x != null) { x.onlyA(); }
  const y = x != null && x.onlyA();
  return x ? x.onlyA() : null;
}
export function union(x: A | B) {
  x.onlyA();
  x.onlyB();
  x.shared();
  x.id;
}
export function shadowed(x: A) {
  if (x instanceof A) {
    const x = new B();
    x.onlyB();
  }
}
export function strUnion(x: string | number) {
  if (typeof x === "string") { return x.length; }
  if ("number" === typeof x) { return x.toFixed(); }
}
"#,
    );
    assert_eq!(
        def_at(&root, "types.ts", "x.length", 0, 2)[..],
        ["globals.d.ts:1"]
    );
    assert_eq!(
        def_at(&root, "types.ts", "x.toFixed", 0, 2)[..],
        ["globals.d.ts:2"]
    );
    assert_eq!(
        def_at(&root, "types.ts", "x.onlyA", 0, 2)[..],
        ["types.ts:2"],
        "untyped x instanceof A"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.onlyA", 0, 7)[..],
        ["types.ts:2"],
        "if body"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.shared", 0, 7)[..],
        ["types.ts:2"],
        "if condition with &&"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.onlyA", 1, 7)[..],
        ["types.ts:2"],
        "&& right-hand side"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.onlyA", 2, 7)[..],
        ["types.ts:2"],
        "ternary consequent"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.onlyA", 3, 7)[..],
        ["types.ts:2"],
        "while body"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.onlyA", 4, 7)[..],
        ["types.ts:2"],
        "unbraced if"
    );
    assert_eq!(
        def_at(&root, "types.ts", "target.onlyA", 5, 7)[..],
        ["types.ts:2"],
        "parenthesized condition"
    );
    for k in 0..4 {
        assert_eq!(
            def_at(&root, "types.ts", "x.onlyA", 1 + k, 2)[..],
            ["types.ts:2"],
            "truthy/null narrowing occurrence {k}"
        );
    }
    assert_eq!(def_at(&root, "types.ts", "x.onlyA", 5, 2)[..], ["types.ts:2"]);
    assert_eq!(def_at(&root, "types.ts", "x.onlyB", 0, 2)[..], ["types.ts:3"]);
    assert_eq!(def_at(&root, "types.ts", "x.shared", 0, 2)[..], ["types.ts:2"]);
    assert_eq!(def_at(&root, "types.ts", "x.id", 0, 2)[..], ["types.ts:1"]);
    assert_eq!(def_at(&root, "types.ts", "x.onlyB", 1, 2)[..], ["types.ts:3"]);
    assert_eq!(
        def_at(&root, "types.ts", "x.length", 1, 2)[..],
        ["globals.d.ts:1"]
    );
    assert_eq!(
        def_at(&root, "types.ts", "x.toFixed", 1, 2)[..],
        ["globals.d.ts:2"]
    );
    assert_eq!(
        def(&root, "hover.ts", "closest(", 0)[..],
        ["globals.d.ts:4"],
        "hoverCard-style instanceof narrowing in an && chain"
    );
}

#[test]
fn record_index_types_and_alias_expansion() {
    let root = temp("record");
    put(
        &root,
        "rec.ts",
        r#"export interface User {
  name: string;
  profile: { bio: string };
}
export type Users = Record<string, User>;
export function read(users: Record<string, User>, byAlias: Users) {
  users.admin.name;
  users["admin"].profile.bio;
  byAlias.root.name;
  users.admin.profile.bio;
}
"#,
    );
    assert_eq!(def(&root, "rec.ts", "name;", 0)[..], ["rec.ts:2"]);
    assert_eq!(def(&root, "rec.ts", "bio;", 0)[..], ["rec.ts:3"]);
    assert_eq!(def(&root, "rec.ts", "name;", 1)[..], ["rec.ts:2"]);
    assert_eq!(def(&root, "rec.ts", "bio;", 1)[..], ["rec.ts:3"]);
}

#[test]
fn repo_textfield_source_forward_ref_props() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let src = fs::read_to_string(repo.join("src/ui/TextField.tsx")).unwrap();
    let root = temp("textfield");
    put(&root, "TextField.tsx", &src);
    assert_eq!(
        def(&root, "TextField.tsx", "trailing,", 0)[..],
        ["TextField.tsx:6"]
    );
    assert_eq!(
        def(&root, "TextField.tsx", "trailing ?", 0)[..],
        ["TextField.tsx:11"]
    );
    let path = root.join("TextField.tsx");
    let text = fs::read_to_string(&path).unwrap();
    let h = hover_sync(
        &root.to_string_lossy(),
        &path.to_string_lossy(),
        None,
        at(&text, "trailing ?", 0),
    )
    .unwrap();
    assert_eq!(h.kind, "parameter");
    assert!(h.signature.contains("trailing"), "{}", h.signature);
}

#[test]
fn generic_jsx_tags_inline_literals_and_destructured_vars() {
    let root = temp("round2");
    // Inline type literal properties carry their annotation type into member
    // access (SideChip in FileCompareViewer.tsx).
    put(
        &root,
        "inline.ts",
        r#"export interface CompareFileRef {
  path: string;
  name: string;
}
function SideChip({ side }: { side: CompareFileRef; label: string }) {
  return side.path;
}
"#,
    );
    assert_eq!(
        def_at(&root, "inline.ts", "side.path", 0, 5)[..],
        ["inline.ts:2"]
    );
    // Destructuring a function's returned object literal lands on the
    // object property (terminalSearch.test.ts).
    put(
        &root,
        "search.ts",
        r#"function fake() {
  const selected: number[] = [];
  return { term: 1, selected };
}
const { selected } = fake();
selected;
"#,
    );
    assert_eq!(
        def(&root, "search.ts", "selected } = fake", 0)[..],
        ["search.ts:3"]
    );
    // Destructuring a for-of element whose array comes from an interface
    // property (python.ts).
    put(
        &root,
        "lines.ts",
        r#"interface PyLine {
  from: number;
  to: number;
  indent: number;
}
interface PyTokens { lines: PyLine[]; }
export function extract(t: PyTokens) {
  for (const line of t.lines) {
    const { from, to, indent } = line;
    use(to);
  }
}
"#,
    );
    assert_eq!(
        def(&root, "lines.ts", "to, indent", 0)[..],
        ["lines.ts:3"]
    );
    // Generic JSX tags (<Segmented<DocWidth>>) must keep the lexer's bracket
    // balancing and scopes intact (SettingsModal.tsx).
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let src = fs::read_to_string(repo.join("src/features/settings/SettingsModal.tsx")).unwrap();
    put(&root, "SettingsModal.tsx", &src);
    assert_eq!(
        def(&root, "SettingsModal.tsx", "rowMatches", 1)[..],
        ["SettingsModal.tsx:919"]
    );
    assert_eq!(
        def(&root, "SettingsModal.tsx", "container.addEventListener(\"touchstart\"", 0)[..],
        ["SettingsModal.tsx:977"]
    );
}

#[test]
fn generic_call_return_substitution_hooks_and_component_props() {
    let root = temp("generics");
    put(
        &root,
        "hooks.ts",
        r#"export interface User {
  name: string;
  age: number;
}
export interface Box<T> {
  value: T;
  get(): T;
  map: () => T;
}
export function useRef<T>(initialValue: T | null): RefObject<T | null> { return null as any; }
export interface RefObject<T> {
  current: T | null;
}
export type SetStateAction<S> = S | ((prev: S) => S);
export type Dispatch<A> = (value: A) => void;
export function useState<S = undefined>(): [S | undefined, Dispatch<SetStateAction<S | undefined>>] { return null as any; }
export function useState<S>(initialState: S | ((prev: S) => S)): [S, Dispatch<SetStateAction<S>>] { return null as any; }
export function makeBox<T>(value: T): Box<T> { return null as any; }
export function makePair<T>(value: T): [T, T] { return null as any; }
export function memo<T>(factory: () => T, deps: unknown[]): T { return null as any; }
export class Holder<T> { item: T; constructor(item: T) { this.item = item; } }
export function Panel(props: { title: string; count: number }) { return props.title; }
export type PanelProps = ComponentProps<typeof Panel>;
export const Wrapped = forwardRef<HTMLDivElement, PanelProps>(function Wrapped({ title }) { return title; });
export type WrappedProps = ComponentPropsWithRef<typeof Wrapped>;
export const useHooks = (user: User) => {
  const [state, setState] = useState<User>();
  const ref = useRef<User>(null);
  const box = makeBox<User>(user);
  const [first, second] = makePair<User>(user);
  const cached = memo<User>(() => user, []);
  const holder: Holder<User> = new Holder<User>(user);
  state.name;
  ref.current?.name;
  box.value.name;
  box.get().name;
  box.map().name;
  first.name;
  second.name;
  cached.name;
  holder.item.name;
  const panel: PanelProps = { title: "t", count: 1 };
  panel.title;
  const wrapped: WrappedProps = { title: "t" };
  wrapped.title;
  const same = id<User>(user);
  same.name;
  const inferredHolder = new Holder<User>(user);
  inferredHolder.item.name;
  const wb: WrappedBox<User> = { item: user };
  wb.item.name;
  const ub: UserBox = { baseValue: user, extra: 1 };
  ub.baseValue.name;
  const dv: Derived<User> = { baseValue: user };
  dv.baseValue.name;
  const refs = useRef<(User | null)[]>([]);
  refs.current[0]?.name;
  const picked = pick<User>(user);
  picked.name;
};
export function id<T>(value: T): T { return value; }
export const pick = <T>(value: T): T => value;
export type WrappedBox<T> = { item: T };
export interface BaseBox<T> { baseValue: T; }
export interface UserBox extends BaseBox<User> { extra: number; }
export interface Derived<T> extends BaseBox<T> {}
"#,
    );
    let want = vec![
        ("state.name", 6, vec!["hooks.ts:2"]),
        ("current?.name", 9, vec!["hooks.ts:2"]),
        ("value.name", 6, vec!["hooks.ts:2"]),
        ("get().name", 6, vec!["hooks.ts:2"]),
        ("map().name", 6, vec!["hooks.ts:2"]),
        ("first.name", 6, vec!["hooks.ts:2"]),
        ("second.name", 7, vec!["hooks.ts:2"]),
        ("cached.name", 7, vec!["hooks.ts:2"]),
        ("holder.item.name", 12, vec!["hooks.ts:2"]),
        ("panel.title", 6, vec!["hooks.ts:22"]),
        ("wrapped.title", 8, vec!["hooks.ts:22"]),
        ("same.name", 5, vec!["hooks.ts:2"]),
        ("wb.item.name", 8, vec!["hooks.ts:2"]),
        ("ub.baseValue.name", 13, vec!["hooks.ts:2"]),
        ("dv.baseValue.name", 13, vec!["hooks.ts:2"]),
        ("refs.current[0]?.name", 17, vec!["hooks.ts:2"]),
        ("picked.name", 7, vec!["hooks.ts:2"]),
    ];
    for (needle, delta, expected) in want {
        assert_eq!(
            def_at(&root, "hooks.ts", needle, 0, delta)[..],
            expected[..],
            "{needle}"
        );
    }
    assert_eq!(
        def_at(&root, "hooks.ts", "item.name", 1, 5)[..],
        ["hooks.ts:2"],
        "new Holder<User>()"
    );
    put(
        &root,
        "inline-hooks.ts",
        r#"export function useState<S = undefined>(): [S | undefined, S] { return null as any; }
function usePoint() {
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  return point?.x;
}
"#,
    );
    assert_eq!(
        def_at(&root, "inline-hooks.ts", "point?.x", 0, 7)[..],
        ["inline-hooks.ts:3"]
    );
    put(
        &root,
        "memo.ts",
        r#"export function Panel(props: { title: string; count: number }) { return null as any; }
export const MemoPanel = memo(Panel);
export type MemoProps = ComponentPropsWithoutRef<typeof MemoPanel>;
export function useMemoPanel(p: MemoProps) { return p.title; }
"#,
    );
    assert_eq!(
        def_at(&root, "memo.ts", "p.title", 0, 2)[..],
        ["memo.ts:1"]
    );
}

#[test]
fn discriminated_union_narrowing_in_switch_if_and_ternary() {
    let root = temp("discriminant");
    put(
        &root,
        "shapes.ts",
        r#"type Shape =
  | { kind: "circle"; radius: number }
  | { kind: "square"; side: number };
interface Box { kind: "box"; size: number }
function area(shape: Shape) {
  switch (shape.kind) {
    case "circle": return shape.radius;
    case "square": return shape.side;
  }
}
function check(shape: Shape) {
  if (shape.kind === "square") return shape.side;
  return shape.kind === "circle" ? shape.radius : 0;
}
function both(shape: Shape | Box) {
  if (shape.kind === "box") return shape.size;
  return 0;
}
"#,
    );
    assert_eq!(def_at(&root, "shapes.ts", "shape.radius", 0, 6)[..], ["shapes.ts:2"]);
    assert_eq!(def_at(&root, "shapes.ts", "shape.side", 0, 6)[..], ["shapes.ts:3"]);
    assert_eq!(def_at(&root, "shapes.ts", "shape.side", 1, 6)[..], ["shapes.ts:3"]);
    assert_eq!(def_at(&root, "shapes.ts", "shape.radius", 1, 6)[..], ["shapes.ts:2"]);
    assert_eq!(def_at(&root, "shapes.ts", "shape.size", 0, 6)[..], ["shapes.ts:4"]);
}
