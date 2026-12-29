use super::query::{definition_sync, hover_sync};
use super::scope;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_ws(label: &str) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "lume-py-nav-{}-{}-{}",
        label,
        std::process::id(),
        unique
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let dir = dunce::canonicalize(&dir).unwrap_or(dir);
    crate::files::scope::register(&dir);
    dir
}

fn write(root: &Path, rel: &str, content: &str) -> PathBuf {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&path, content).unwrap();
    path
}

fn path_str(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn slash(path: &str) -> String {
    path.replace('\\', "/")
}

fn path_key(path: &Path) -> String {
    slash(&path_str(path))
}

fn at(text: &str, needle: &str, nth: usize, delta: usize) -> u32 {
    let mut index = 0usize;
    let mut found = None;
    for i in 0..=nth {
        index = text[index..]
            .find(needle)
            .map(|offset| index + offset)
            .unwrap_or_else(|| panic!("needle not found: {}", needle));
        found = Some(index);
        if i < nth {
            index += needle.len();
        }
    }
    let byte = found.unwrap() + delta;
    text[..byte].encode_utf16().count() as u32
}

fn def(ws: &Path, file: &Path, text: &str, offset: u32) -> super::query::PyDefinition {
    definition_sync(&path_str(ws), &path_str(file), Some(text.to_string()), offset)
}

fn hov(ws: &Path, file: &Path, text: &str, offset: u32) -> Option<super::query::PyHover> {
    hover_sync(&path_str(ws), &path_str(file), Some(text.to_string()), offset)
}

fn first(result: &super::query::PyDefinition) -> &super::query::PyLocation {
    assert!(!result.locations.is_empty(), "expected at least one location");
    &result.locations[0]
}

fn line_of(text: &str, needle: &str) -> u32 {
    text[..text.find(needle).unwrap_or_else(|| panic!("needle not found: {needle}"))]
        .matches('\n')
        .count() as u32
        + 1
}

fn line_of_nth(text: &str, needle: &str, nth: usize) -> u32 {
    let mut offset = 0usize;
    let mut found = None;
    for _ in 0..=nth {
        let position = text[offset..]
            .find(needle)
            .unwrap_or_else(|| panic!("needle not found: {needle}"))
            + offset;
        found = Some(position);
        offset = position + needle.len();
    }
    text[..found.unwrap()].matches('\n').count() as u32 + 1
}

#[test]
fn locals_self_attributes_docstrings_and_star_params() {
    let ws = temp_ws("locals");
    let text = [
        "class Store:",
        "    \"\"\"Keeps things.\"\"\"",
        "    def __init__(self, path: str, *items, **opts):",
        "        self.path = path",
        "        self.count = 0",
        "",
        "    def load(self, retries: int = 3) -> dict:",
        "        \"\"\"Load the store.",
        "",
        "        Returns the parsed data.",
        "        \"\"\"",
        "        print(self.path, retries, items_missing)",
        "        return {}",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let attr = first(&def(&ws, &file, &text, at(&text, "self.path,", 0, 6))).clone();
    assert_eq!((attr.line, attr.column, attr.kind.as_str()), (4, 14, "attribute"));
    let param = hov(&ws, &file, &text, at(&text, "retries,", 0, 0)).unwrap();
    assert_eq!(param.signature, "param retries: int = 3");
    let star = hov(&ws, &file, &text, at(&text, "items", 0, 0)).unwrap();
    assert_eq!(star.signature, "param *items");
    let doc = hov(&ws, &file, &text, at(&text, "load", 0, 0)).unwrap();
    assert_eq!(doc.signature, "def load(self, retries: int = 3) -> dict");
    assert_eq!(doc.doc.as_deref(), Some("Load the store.\n\nReturns the parsed data."));
    assert_eq!(doc.location.as_ref().unwrap().detail, "app/main.py:7");
    let self_hover = hov(&ws, &file, &text, at(&text, "self.count", 0, 1)).unwrap();
    assert_eq!(self_hover.signature, "param self: Store");
}

#[test]
fn dataclass_field_through_parameter_and_import() {
    let ws = temp_ws("dataclass");
    let models = [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class Config:",
        "    \"\"\"Config.\"\"\"",
        "    retries: int = 3",
        "",
    ]
    .join("\n");
    let models_path = write(&ws, "app/models.py", &models);
    write(&ws, "app/__init__.py", "");
    let text = "from .models import Config\n\ndef run(cfg: Config):\n    return cfg.retries\n";
    let file = write(&ws, "app/main.py", text);
    let field = first(&def(&ws, &file, text, at(text, "retries", 0, 0))).clone();
    assert_eq!((slash(&field.path), field.line, field.column, field.kind.as_str()),
        (path_key(&models_path), 6, 5, "attribute"));
    let hover = hov(&ws, &file, text, at(text, "retries", 0, 0)).unwrap();
    assert_eq!(hover.signature, "attribute retries: int = 3");
    let cls = first(&def(&ws, &file, text, at(text, "Config", 1, 0))).clone();
    assert_eq!((slash(&cls.path), cls.line), (path_key(&models_path), 4));
    let from_import = first(&def(&ws, &file, text, at(text, "Config", 0, 0))).clone();
    assert_eq!(from_import.line, 4);
}

#[test]
fn reexport_constructor_return_annotation_and_optional() {
    let ws = temp_ws("reexport");
    write(
        &ws,
        "pkg/__init__.py",
        "from .client import Client\nfrom .factory import make_client\n",
    );
    let mut client = vec!["from .base import Base".to_string()];
    while client.len() < 9 {
        client.push(String::new());
    }
    client.push("class Client(Base):".to_string());
    client.push("    pass".to_string());
    write(&ws, "pkg/client.py", &client.join("\n"));
    let mut base = vec![String::new(), "class Base:".to_string()];
    while base.len() < 19 {
        base.push(String::new());
    }
    base.push("    def get(self, url: str) -> Response:".to_string());
    base.push("        \"\"\"Send a GET.\"\"\"".to_string());
    base.push("        pass".to_string());
    write(&ws, "pkg/base.py", &base.join("\n"));
    write(
        &ws,
        "pkg/factory.py",
        "from .client import Client\n\ndef make_client() -> Client:\n    return Client()\n",
    );
    write(&ws, "app/__init__.py", "");
    let text = [
        "from typing import Optional",
        "from pkg import Client, make_client",
        "",
        "c = Client()",
        "c.get",
        "x = make_client()",
        "x.get",
        "def use(o: Optional[Client] = None, l: 'Client | None' = None):",
        "    o.get",
        "    l.get",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    for nth in 0..4 {
        let get = first(&def(&ws, &file, &text, at(&text, ".get", nth, 1))).clone();
        assert_eq!(
            (Path::new(&get.path).file_name().and_then(|name| name.to_str()).unwrap(), get.line, get.kind.as_str()),
            ("base.py", 20, "method"),
            "get #{}",
            nth
        );
    }
    let hover = hov(&ws, &file, &text, at(&text, ".get", 0, 1)).unwrap();
    assert_eq!(hover.doc.as_deref(), Some("Send a GET."));
    assert_eq!(hover.location.unwrap().detail, "pkg/base.py:20");
}

#[test]
fn module_attribute_chains_os_path_and_sibling() {
    let ws = temp_ws("modules");
    let site = ws.join(".venv/lib/python3.12/site-packages");
    fs::create_dir_all(&site).unwrap();
    fs::write(ws.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    fs::write(site.join("os.py"), "# os shim\n").unwrap();
    let mut posix = String::new();
    for _ in 0..70 {
        posix.push('\n');
    }
    posix.push_str("def join(a, *p):\n    return a\n");
    fs::write(site.join("posixpath.py"), posix).unwrap();
    write(&ws, "app/__init__.py", "");
    write(&ws, "app/sibling.py", "\n\ndef helper() -> None:\n    pass\n");
    write(&ws, "pkg/__init__.py", "");
    let mut sub = String::new();
    for _ in 0..8 {
        sub.push('\n');
    }
    sub.push_str("thing = 1\n");
    write(&ws, "pkg/sub.py", &sub);
    let text = "import os\nfrom . import sibling\nimport pkg.sub as ps\n\nos.path.join('a')\nsibling.helper()\nps.thing\n";
    let file = write(&ws, "app/main.py", text);
    let join = first(&def(&ws, &file, text, at(text, "join", 0, 0))).clone();
    assert_eq!(
        (Path::new(&join.path).ends_with("site-packages/posixpath.py"), join.line, join.detail.as_str()),
        (true, 71, ".venv/lib/python3.12/site-packages/posixpath.py:71")
    );
    let os = first(&def(&ws, &file, text, at(text, "os.path", 0, 0))).clone();
    assert!(Path::new(&os.path).ends_with("site-packages/os.py"));
    assert_eq!(os.kind, "module");
    let helper = first(&def(&ws, &file, text, at(text, "helper", 0, 0))).clone();
    assert!(Path::new(&helper.path).ends_with("app/sibling.py"));
    assert_eq!(helper.line, 3);
    let sibling = first(&def(&ws, &file, text, at(text, "sibling", 1, 0))).clone();
    assert!(Path::new(&sibling.path).ends_with("app/sibling.py"));
    assert_eq!(sibling.kind, "module");
    let thing = first(&def(&ws, &file, text, at(text, "thing", 0, 0))).clone();
    assert_eq!(thing.line, 9);
    let pkg = first(&def(&ws, &file, text, at(text, "sub as", 0, 0))).clone();
    assert!(Path::new(&pkg.path).ends_with("pkg/sub.py"));
}

#[test]
fn iteration_unpacking_builtins_and_with_targets() {
    let ws = temp_ws("iter");
    let mut models = vec!["class Item:".to_string(), "    name: str".to_string()];
    while models.len() < 9 {
        models.push(String::new());
    }
    models.push("class Session:".to_string());
    models.push("    pass".to_string());
    models.push("    def query(self):".to_string());
    models.push("        pass".to_string());
    write(&ws, "app/models.py", &models.join("\n"));
    write(&ws, "app/__init__.py", "");
    let text = [
        "from .models import Item, Session",
        "def f(items: list[Item], table: dict[str, Item]):",
        "    for item in items:",
        "        item.name",
        "    for i, it in enumerate(items):",
        "        it.name",
        "    for key, value in table.items():",
        "        value.name",
        "    with Session() as s:",
        "        s.query",
        "    n = len(items)",
        "    n.bit_length",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    for nth in 0..3 {
        let name = first(&def(&ws, &file, &text, at(&text, ".name", nth, 1))).clone();
        assert!(Path::new(&name.path).ends_with("app/models.py"), "name #{}", nth);
        assert_eq!(name.line, 2, "name #{}", nth);
    }
    let query = first(&def(&ws, &file, &text, at(&text, "query", 0, 0))).clone();
    assert_eq!(query.line, 12);
    let len = hov(&ws, &file, &text, at(&text, "len", 0, 0)).unwrap();
    assert_eq!(len.signature, "len(obj, /) -> int");
    assert!(len.location.is_none());
    assert!(def(&ws, &file, &text, at(&text, "len", 0, 0)).locations.is_empty());
    assert!(def(&ws, &file, &text, at(&text, "bit_length", 0, 0)).locations.is_empty());
    let n = hov(&ws, &file, &text, at(&text, "n.bit", 0, 0)).unwrap();
    assert_eq!(n.signature, "var n: int");
}

#[test]
fn local_classes_bases_super_classmethod_and_keywords() {
    let ws = temp_ws("classes");
    let text = [
        "class Base:",
        "    def save(self, force: bool = False) -> None: ...",
        "class User(Base):",
        "    def save(self, force=False):",
        "        super().save(force=force)",
        "        self.save",
        "    @classmethod",
        "    def create(cls) -> 'User':",
        "        return cls()",
        "u = User.create()",
        "u.save(force=True)",
        "Base().save",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let via_super = first(&def(&ws, &file, &text, at(&text, "save(force", 0, 0))).clone();
    assert_eq!(via_super.line, 2);
    let own = first(&def(&ws, &file, &text, at(&text, "self.save", 0, 5))).clone();
    assert_eq!(own.line, 4);
    let created = first(&def(&ws, &file, &text, at(&text, "u.save", 0, 2))).clone();
    assert_eq!(created.line, 4);
    let inherited = first(&def(&ws, &file, &text, at(&text, "Base().save", 0, 7))).clone();
    assert_eq!(inherited.line, 2);
    let keyword = first(&def(&ws, &file, &text, at(&text, "force=True", 0, 0))).clone();
    assert_eq!((keyword.line, keyword.kind.as_str()), (4, "param"));
}

#[test]
fn class_scope_is_not_visible_from_methods() {
    let ws = temp_ws("classscope");
    let text = "limit = 1\nclass A:\n    limit = 2\n    def f(self):\n        return limit\n";
    let file = write(&ws, "app/main.py", text);
    let found = first(&def(&ws, &file, text, at(text, "limit", 2, 0))).clone();
    assert_eq!(found.line, 1);
}

#[test]
fn star_imports_and_unknown_receiver_search_fallback() {
    let ws = temp_ws("star");
    write(&ws, "helpers.py", "\n\n\n\ndef render():\n    pass\n");
    let mut cache = vec![String::new(); 28];
    cache.push("class Cache:".to_string());
    cache.push("    def refresh(self):".to_string());
    cache.push("        pass".to_string());
    write(&ws, "lib/cache.py", &cache.join("\n"));
    let text = "from helpers import *\n\nrender()\nload_thing().refresh()\n";
    let file = write(&ws, "main.py", text);
    let render = first(&def(&ws, &file, text, at(text, "render", 0, 0))).clone();
    assert!(Path::new(&render.path).ends_with("helpers.py"));
    assert_eq!(render.line, 5);
    assert!(hov(&ws, &file, text, at(text, "refresh", 0, 0)).is_none());
    let refresh = def(&ws, &file, text, at(text, "refresh", 0, 0));
    assert!(refresh.approximate);
    assert!(!refresh.locations.is_empty());
    assert!(Path::new(&refresh.locations[0].path).ends_with("lib/cache.py"));
    assert_eq!(refresh.locations[0].kind, "function");
    assert_eq!(refresh.locations[0].detail, "lib/cache.py:30");
}

#[test]
fn comments_strings_keywords_and_unresolved_native_import_degrade() {
    let ws = temp_ws("degrade");
    let missing = format!("lume_missing_pkg_{}", std::process::id());
    let text = format!(
        "import {}  # {} here\ns = '{}'\nif {}:\n    {}.loads\n",
        missing, missing, missing, missing, missing
    );
    let file = write(&ws, "main.py", &text);
    assert!(def(&ws, &file, &text, at(&text, &missing, 1, 0)).locations.is_empty());
    assert!(def(&ws, &file, &text, at(&text, &missing, 2, 0)).locations.is_empty());
    assert!(def(&ws, &file, &text, at(&text, "if", 0, 0)).locations.is_empty());
    let local = first(&def(&ws, &file, &text, at(&text, &missing, 3, 0))).clone();
    assert_eq!((local.line, local.kind.as_str()), (1, "import"));
}

#[test]
fn utf16_offsets_and_columns_support_non_bmp_text() {
    let ws = temp_ws("utf16");
    let text = "x = \"😀\"; value = 1\nvalue\n";
    let file = write(&ws, "main.py", text);
    let offset = at(text, "value", 1, 0);
    let location = first(&def(&ws, &file, text, offset)).clone();
    assert_eq!((location.line, location.column, location.kind.as_str()), (1, 11, "variable"));
}

#[test]
fn typing_helpers_match_typescript_behavior() {
    assert_eq!(
        scope::split_type_args("a, b[C, D], (e, f)", ','),
        vec!["a", "b[C, D]", "(e, f)"]
    );
    assert_eq!(scope::split_type_args("int | None | str", '|'), vec!["int", "None", "str"]);
    let (base, args) = scope::py_generic("typing.List[int]");
    assert_eq!(base, "typing.List");
    assert_eq!(args, vec!["int"]);
    let (plain, none) = scope::py_generic("Plain");
    assert_eq!(plain, "Plain");
    assert!(none.is_empty());
    assert_eq!(scope::py_unwrap_type("Optional[Client]"), "Client");
    assert_eq!(scope::py_unwrap_type("'Client | None'"), "Client");
    assert_eq!(scope::py_unwrap_type("Union[None, int, str]"), "int");
    assert_eq!(scope::py_unwrap_type("Annotated[list[str], 'meta']"), "list[str]");
    assert_eq!(scope::py_unwrap_type("ClassVar[int]"), "int");
    assert_eq!(scope::py_unwrap_type("Final[str]"), "str");
    assert_eq!(scope::py_unwrap_type("Optional[list[Client]]"), "list[Client]");
    assert_eq!(scope::py_union_types("A | B"), vec!["A", "B"]);
    assert_eq!(scope::py_union_types("Optional[A]"), vec!["A"]);
    assert_eq!(scope::py_union_types("Union[None, A, B]"), vec!["A", "B"]);
    assert_eq!(scope::py_union_types("Annotated[A | B, 'meta']"), vec!["A", "B"]);
    assert_eq!(scope::py_union_types("'A | B'"), vec!["A", "B"]);
    assert_eq!(scope::py_union_types("Literal['a|b']"), vec!["Literal['a|b']"]);
    assert_eq!(scope::py_elem_type("list[Item]").as_deref(), Some("Item"));
    assert_eq!(scope::py_elem_type("dict[str, Item]").as_deref(), Some("str"));
    assert_eq!(scope::py_elem_type("tuple[int, str]").as_deref(), Some("int"));
    assert_eq!(scope::py_elem_type("tuple[()]"), None);
    assert_eq!(scope::py_elem_type("str").as_deref(), Some("str"));
    assert_eq!(scope::py_elem_type("Optional[list[Item]]").as_deref(), Some("Item"));
    assert_eq!(scope::py_tuple_elem("tuple[int, str]", 1).as_deref(), Some("str"));
    assert_eq!(scope::py_tuple_elem("tuple[int, ...]", 3).as_deref(), Some("int"));
    assert_eq!(scope::py_tuple_elem("Optional[tuple[int, str]]", 1).as_deref(), Some("str"));
    assert_eq!(scope::py_tuple_elem("list[int]", 0), None);
    assert_eq!(super::resolve::guess_py_package("/usr/lib/python3.12/posixpath.py"), "posixpath");
    assert_eq!(super::resolve::guess_py_package("/x/site-packages/requests/api.py"), "requests");
}

#[test]
fn partial_and_broken_code_never_panics() {
    let ws = temp_ws("partial");
    let cases = [
        "def f(x:\n",
        "x = [1, 2\n",
        "s = \"unterminated\n",
        "class A(\n",
        "from . import (\n",
        "lambda x: x\n",
        "match x:\n    case Point() as p:\n        p\n",
        "with (a as b,\n",
        "'😀'\n",
        "\"\"\"😀 doc\"\"\"\n",
    ];
    for (index, text) in cases.iter().enumerate() {
        let file = write(&ws, &format!("main{}.py", index), text);
        let _ = definition_sync(&path_str(&ws), &path_str(&file), Some(text.to_string()), 0);
        let _ = hover_sync(&path_str(&ws), &path_str(&file), Some(text.to_string()), 2);
    }
}

#[test]
fn generic_classes_substitute_type_arguments() {
    let ws = temp_ws("generics");
    let text = [
        "from typing import Generic, Optional, TypeVar",
        "",
        "T = TypeVar(\"T\")",
        "",
        "class User:",
        "    name: str",
        "    def greet(self) -> str:",
        "        return self.name",
        "",
        "class Box(Generic[T]):",
        "    def __init__(self, value: T):",
        "        self.value: T = value",
        "    def get(self) -> T:",
        "        return self.value",
        "    def maybe(self) -> Optional[T]:",
        "        return self.value",
        "    def many(self) -> list[T]:",
        "        return [self.value]",
        "    def fluent(self):",
        "        return self",
        "    def __enter__(self):",
        "        return self",
        "",
        "b = Box[User]()",
        "b.value.name",
        "b.get().name",
        "b.maybe().name",
        "b.many()[0].name",
        "b2: Box[User] = Box()",
        "b2.get().name",
        "class UserBox(Box[User]):",
        "    pass",
        "ub = UserBox()",
        "ub.get().name",
        "ub.value.name",
        "b.fluent().get().name",
        "with Box[User]() as held:",
        "    held.get().name",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let name_line = line_of(&text, "name: str");
    for nth in 0..9 {
        let found = first(&def(&ws, &file, &text, at(&text, ".name", nth, 1))).clone();
        assert_eq!(
            (found.kind.as_str(), found.line),
            ("attribute", name_line),
            ".name #{}",
            nth
        );
    }
    let get_line = line_of(&text, "def get(self) -> T");
    for (needle, delta) in [("b.get", 2), ("b2.get", 3), ("ub.get", 3)] {
        let found = first(&def(&ws, &file, &text, at(&text, needle, 0, delta))).clone();
        assert_eq!((found.kind.as_str(), found.line), ("method", get_line), "{needle}");
    }
    let value_line = line_of(&text, "self.value: T = value");
    let value = first(&def(&ws, &file, &text, at(&text, "b.value", 0, 2))).clone();
    assert_eq!((value.kind.as_str(), value.line), ("attribute", value_line));
}

#[test]
fn generic_typevar_bound_pep695_and_generic_alias() {
    let ws = temp_ws("generic2");
    let text = [
        "from typing import Generic, TypeVar",
        "",
        "T = TypeVar(\"T\", bound=User)",
        "",
        "class User:",
        "    name: str",
        "",
        "class Repo(Generic[T]):",
        "    def __init__(self, item: T):",
        "        self.item = item",
        "    def get(self) -> T:",
        "        return self.item",
        "",
        "def use(r: Repo):",
        "    r.get().name",
        "    r.item.name",
        "",
        "class Pair[K, V]:",
        "    def __init__(self, key: K, value: V):",
        "        self.key = key",
        "        self.value = value",
        "    def second(self) -> V:",
        "        return self.value",
        "",
        "p = Pair[str, User]()",
        "p.second().name",
        "p.value.name",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let name_line = line_of(&text, "name: str");
    for nth in 0..4 {
        let found = first(&def(&ws, &file, &text, at(&text, ".name", nth, 1))).clone();
        assert_eq!(
            (found.kind.as_str(), found.line),
            ("attribute", name_line),
            ".name #{}",
            nth
        );
    }
    let second_line = line_of(&text, "def second(self) -> V");
    let second = first(&def(&ws, &file, &text, at(&text, "p.second", 0, 2))).clone();
    assert_eq!((second.kind.as_str(), second.line), ("method", second_line));
}

#[test]
fn mro_diamond_and_super_follow_c3() {
    let ws = temp_ws("mro");
    let text = [
        "class Root:",
        "    def shared(self) -> None:",
        "        pass",
        "    def root_only(self) -> None:",
        "        pass",
        "",
        "class Left(Root):",
        "    def left_only(self) -> None:",
        "        pass",
        "    def via_super(self):",
        "        super().shared()",
        "",
        "class Right(Root):",
        "    def shared(self) -> None:",
        "        pass",
        "    def right_only(self) -> None:",
        "        pass",
        "",
        "class Diamond(Left, Right):",
        "    def call(self):",
        "        super().shared()",
        "",
        "class Sub(Diamond):",
        "    def call(self):",
        "        super().shared()",
        "",
        "d = Diamond()",
        "d.shared",
        "d.left_only",
        "d.right_only",
        "d.root_only",
        "Left().via_super",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let shared_line = line_of(&text, "    def shared(self) -> None:",);
    // The first shared is Root; Right overrides it.
    let right_shared = line_of(&text, "class Right(Root):")
        + text[text.find("class Right(Root):").unwrap()..]
            .lines()
            .skip(1)
            .position(|line| line.contains("def shared"))
            .unwrap() as u32
        + 1;
    assert_ne!(shared_line, right_shared);
    let d_shared = first(&def(&ws, &file, &text, at(&text, "d.shared", 0, 2))).clone();
    assert_eq!((d_shared.kind.as_str(), d_shared.line), ("method", right_shared));
    let left = first(&def(&ws, &file, &text, at(&text, "d.left_only", 0, 2))).clone();
    assert_eq!(left.line, line_of(&text, "def left_only"));
    let right = first(&def(&ws, &file, &text, at(&text, "d.right_only", 0, 2))).clone();
    assert_eq!(right.line, line_of(&text, "def right_only"));
    let root = first(&def(&ws, &file, &text, at(&text, "d.root_only", 0, 2))).clone();
    assert_eq!(root.line, line_of(&text, "def root_only"));
    // Left.via_super skips Left and reaches Root.shared; super().shared()
    // inside Diamond and Sub resolves through C3 to Right.
    let left_super = first(&def(&ws, &file, &text, at(&text, "super().shared", 0, 8))).clone();
    assert_eq!((left_super.kind.as_str(), left_super.line), ("method", shared_line));
    for nth in 1..3 {
        let found = first(&def(&ws, &file, &text, at(&text, "super().shared", nth, 8))).clone();
        assert_eq!((found.kind.as_str(), found.line), ("method", right_shared), "super #{}", nth);
    }
}

#[test]
fn typing_cast_type_aliases_and_property_variants() {
    let ws = temp_ws("typing");
    write(&ws, "app/__init__.py", "");
    write(
        &ws,
        "app/models.py",
        [
            "class Client:",
            "    def get(self) -> str:",
            "        return ''",
            "",
            "class Session:",
            "    def query(self) -> None:",
            "        pass",
            "",
        ]
        .join("\n")
        .as_str(),
    );
    let text = [
        "import typing",
        "from typing import Final, Type, TypeAlias, TypeVar, cast",
        "from functools import cached_property",
        "from .models import Client, Session",
        "",
        "T = TypeVar(\"T\", bound=Client)",
        "Alias: TypeAlias = Client",
        "type ModernAlias = Client",
        "",
        "class Holder:",
        "    @cached_property",
        "    def client(self) -> Client:",
        "        return Client()",
        "    current: Final = Client()",
        "",
        "def handle(raw, cls: type[Session]):",
        "    c = cast(Client, raw)",
        "    c.get",
        "    t = typing.cast(\"Client\", raw)",
        "    t.get",
        "    n = cast(list[Client], raw)",
        "    n[0].get",
        "    a: Alias",
        "    a.get",
        "    m: ModernAlias",
        "    m.get",
        "    Alias().get",
        "    cls().query",
        "    cls2: Type[Client] = Client",
        "    cls2().get",
        "",
        "h = Holder()",
        "h.client.get",
        "h.current.get",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let models = ws.join("app/models.py");
    let models_str = path_key(&models);
    let get = |needle: &str, nth: usize| {
        first(&def(&ws, &file, &text, at(&text, needle, nth, 1))).clone()
    };
    for nth in 0..7 {
        let found = get(".get", nth);
        assert_eq!(
            (slash(&found.path), found.kind.as_str(), found.line),
            (models_str.clone(), "method", 2),
            ".get #{}",
            nth
        );
    }
    let query = get("query", 0);
    assert_eq!(
        (slash(&query.path), query.kind.as_str(), query.line),
        (models_str.clone(), "method", 6)
    );
    let cached = first(&def(&ws, &file, &text, at(&text, "h.client", 0, 2))).clone();
    assert_eq!((cached.kind.as_str(), cached.line), ("property", line_of(&text, "    def client(self) -> Client:")));
    let current = first(&def(&ws, &file, &text, at(&text, "h.current", 0, 2))).clone();
    assert_eq!((current.kind.as_str(), current.line), ("attribute", line_of(&text, "    current: Final = Client()")));
}

#[test]
fn return_inference_and_cross_file_initializers() {
    let ws = temp_ws("infer");
    write(&ws, "app/__init__.py", "");
    write(
        &ws,
        "app/models.py",
        [
            "from .factory import make_client",
            "",
            "class Client:",
            "    def get(self) -> str:",
            "        return ''",
            "",
            "class Repo:",
            "    def __init__(self):",
            "        self.client = make_client()",
            "",
            "default_client = make_client()",
            "",
        ]
        .join("\n")
        .as_str(),
    );
    write(
        &ws,
        "app/factory.py",
        "from .models import Client\n\ndef make_client() -> Client:\n    return Client()\n",
    );
    let text = [
        "from .factory import make_client",
        "from .models import Repo, default_client",
        "",
        "class LocalRepo:",
        "    def __init__(self):",
        "        self.client = make_client()",
        "    def current(self):",
        "        return self.client",
        "    def fresh(self):",
        "        return make_client()",
        "    def fluent(self):",
        "        return self",
        "    @property",
        "    def active(self):",
        "        return self.client",
        "",
        "r = Repo()",
        "r.client.get",
        "default_client.get",
        "lr = LocalRepo()",
        "lr.current().get",
        "lr.fresh().get",
        "lr.active.get",
        "lr.fluent().current().get",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let client_file = ws.join("app/models.py");
    for nth in 0..6 {
        let found = first(&def(&ws, &file, &text, at(&text, ".get", nth, 1))).clone();
        assert_eq!(
            (slash(&found.path), found.kind.as_str(), found.line),
            (path_key(&client_file), "method", 4),
            ".get #{}",
            nth
        );
    }
    let current = first(&def(&ws, &file, &text, at(&text, "lr.current", 0, 3))).clone();
    assert_eq!((current.kind.as_str(), current.line), ("method", line_of(&text, "def current")));
    let active = first(&def(&ws, &file, &text, at(&text, "lr.active", 0, 3))).clone();
    assert_eq!((active.kind.as_str(), active.line), ("property", line_of(&text, "def active")));
}

#[test]
fn star_imports_respect_all_and_explicit_imports() {
    let ws = temp_ws("all");
    write(&ws, "pkg/__init__.py", "from .models import *\n__all__ = ['User']\n");
    write(
        &ws,
        "pkg/models.py",
        [
            "class User:",
            "    def get(self) -> str:",
            "        return ''",
            "class Hidden:",
            "    def run(self) -> None:",
            "        pass",
            "",
        ]
        .join("\n")
        .as_str(),
    );
    let text = [
        "from pkg import *",
        "from pkg import Hidden as Explicit",
        "",
        "u = User()",
        "u.get",
        "e = Explicit()",
        "e.run",
        "Hidden()",
        "",
    ]
    .join("\n");
    let file = write(&ws, "main.py", &text);
    let models = path_key(&ws.join("pkg/models.py"));
    let user = first(&def(&ws, &file, &text, at(&text, "User()", 0, 0))).clone();
    assert_eq!((slash(&user.path), user.line), (models.clone(), 1));
    assert!(!def(&ws, &file, &text, at(&text, "u.get", 0, 2)).approximate);
    let explicit = first(&def(&ws, &file, &text, at(&text, "Explicit()", 0, 0))).clone();
    assert_eq!((slash(&explicit.path), explicit.line), (models.clone(), 4));
    let run = first(&def(&ws, &file, &text, at(&text, "e.run", 0, 2))).clone();
    assert_eq!((slash(&run.path), run.line), (models, 5));
    // Hidden is not re-exported by `from pkg import *`: only the approximate
    // workspace declaration search may find it.
    let hidden = def(&ws, &file, &text, at(&text, "Hidden()", 0, 0));
    assert!(hidden.locations.is_empty() || hidden.approximate);
}

#[test]
fn cross_file_mro_and_generic_imports() {
    let ws = temp_ws("crossmro");
    write(&ws, "pkg/__init__.py", "from .diamond import Diamond\nfrom .box import Box\n");
    let root_src = "class Root:\n    def shared(self):\n        pass\n    def root_only(self):\n        pass\n";
    let right_src = "from .root import Root\nclass Right(Root):\n    def shared(self):\n        pass\n";
    write(&ws, "pkg/root.py", root_src);
    write(&ws, "pkg/left.py", "from .root import Root\nclass Left(Root):\n    def left_only(self):\n        pass\n");
    write(&ws, "pkg/right.py", right_src);
    write(
        &ws,
        "pkg/diamond.py",
        "from .left import Left\nfrom .right import Right\nclass Diamond(Left, Right):\n    pass\n",
    );
    let models_src = "class User:\n    name: str\n";
    write(&ws, "pkg/models.py", models_src);
    write(
        &ws,
        "pkg/box.py",
        [
            "from typing import Generic, TypeVar",
            "from .models import User",
            "T = TypeVar(\"T\")",
            "class Box(Generic[T]):",
            "    def __init__(self, value: T):",
            "        self.value = value",
            "    def get(self) -> T:",
            "        return self.value",
            "",
        ]
        .join("\n")
        .as_str(),
    );
    let text = [
        "from pkg import Box, Diamond",
        "from pkg.models import User",
        "",
        "d = Diamond()",
        "d.shared",
        "d.root_only",
        "b = Box[User]()",
        "b.get().name",
        "b.value.name",
        "",
    ]
    .join("\n");
    let file = write(&ws, "main.py", &text);
    let shared = first(&def(&ws, &file, &text, at(&text, "d.shared", 0, 2))).clone();
    assert_eq!(
        (Path::new(&shared.path).ends_with("pkg/right.py"), shared.line, shared.kind.as_str()),
        (true, line_of(right_src, "def shared"), "method")
    );
    let root_only = first(&def(&ws, &file, &text, at(&text, "d.root_only", 0, 2))).clone();
    assert_eq!(
        (Path::new(&root_only.path).ends_with("pkg/root.py"), root_only.line),
        (true, line_of(root_src, "def root_only"))
    );
    for nth in 0..2 {
        let name = first(&def(&ws, &file, &text, at(&text, ".name", nth, 1))).clone();
        assert_eq!(
            (Path::new(&name.path).ends_with("pkg/models.py"), name.line, name.kind.as_str()),
            (true, line_of(models_src, "name: str"), "attribute"),
            ".name #{}",
            nth
        );
    }
}

#[test]
fn generic_typing_and_cycles_degrade_without_panics() {
    let ws = temp_ws("degrade2");
    let text = [
        "from typing import Generic, TypeVar, cast",
        "T = TypeVar(\"T\")",
        "class Box(Generic[T]):",
        "    def get(self) -> T: ...",
        "class A(B, A):",
        "    pass",
        "class Loop(Loop):",
        "    pass",
        "def broken(x: Box[Unknown], y: T):",
        "    a = cast(Unknown, x)",
        "    a.missing",
        "    b = Box[Unknown]()",
        "    b.get().missing",
        "    return a.missing",
        "type Alias =",
        "class Partial[T(\n",
        "",
    ]
    .join("\n");
    let file = write(&ws, "main.py", &text);
    for needle in ["a.missing", "b.get().missing", "Unknown"] {
        let _ = def(&ws, &file, &text, at(&text, needle, 0, needle.find('.').map_or(0, |_| 2)));
    }
    let missing = def(&ws, &file, &text, at(&text, "a.missing", 0, 2));
    assert!(missing.locations.is_empty() || missing.approximate);
    let _ = hov(&ws, &file, &text, at(&text, "a.missing", 0, 2));
    let _ = def(&ws, &file, &text, at(&text, "Alias", 0, 0));
}

#[test]
fn union_and_optional_members_cover_all_branches() {
    let ws = temp_ws("union");
    let text = [
        "from typing import Annotated, Optional, Union",
        "",
        "class A:",
        "    \"\"\"A.\"\"\"",
        "    def only_a(self) -> None:",
        "        pass",
        "    def shared(self) -> str:",
        "        \"\"\"A shared.\"\"\"",
        "        return 'a'",
        "",
        "class B:",
        "    \"\"\"B.\"\"\"",
        "    def only_b(self) -> None:",
        "        pass",
        "    def shared(self) -> str:",
        "        \"\"\"B shared.\"\"\"",
        "        return 'b'",
        "",
        "class C:",
        "    pass",
        "",
        "def choose(flag: bool) -> A | B:",
        "    return A()",
        "",
        "def maybe(flag: bool) -> Optional[A]:",
        "    return A()",
        "",
        "def legacy(flag: bool) -> Union[A, B]:",
        "    return B()",
        "",
        "def lists(flag: bool) -> list[A] | list[B]:",
        "    return []",
        "",
        "def use(x: A | B, y: Optional[A], z: Union[A, B], w: Annotated[A | B, 'meta'], c: A | C, n: Union[None, A, B]):",
        "    x.only_a",
        "    x.only_b",
        "    x.shared",
        "    y.only_a",
        "    z.only_b",
        "    w.only_b",
        "    c.only_a",
        "    n.only_b",
        "    choose(True).only_b",
        "    maybe(True).only_a",
        "    legacy(True).shared",
        "    for item in lists(True):",
        "        item.only_b",
        "",
        "picked = choose(True)",
        "picked.only_b",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let a_only = line_of(&text, "    def only_a(self) -> None:");
    let b_only = line_of(&text, "    def only_b(self) -> None:");
    let a_shared = line_of_nth(&text, "    def shared(self) -> str:", 0);
    let b_shared = line_of_nth(&text, "    def shared(self) -> str:", 1);
    let loc = |needle: &str, nth: usize| {
        first(&def(&ws, &file, &text, at(&text, needle, nth, 1))).clone()
    };
    for nth in 0..4 {
        let found = loc(".only_a", nth);
        assert_eq!((found.kind.as_str(), found.line), ("method", a_only), ".only_a #{}", nth);
    }
    for nth in 0..7 {
        let found = loc(".only_b", nth);
        assert_eq!((found.kind.as_str(), found.line), ("method", b_only), ".only_b #{}", nth);
    }
    for nth in 0..2 {
        let shared = def(&ws, &file, &text, at(&text, ".shared", nth, 1));
        assert!(!shared.approximate, ".shared #{}", nth);
        let lines: Vec<u32> = shared.locations.iter().map(|l| l.line).collect();
        assert!(
            lines.contains(&a_shared) && lines.contains(&b_shared),
            ".shared #{}: {:?}",
            nth,
            lines
        );
    }
    let hover = hov(&ws, &file, &text, at(&text, "x.shared", 0, 2)).unwrap();
    assert_eq!(hover.doc.as_deref(), Some("A shared."));
    assert_eq!(hover.signature, "def shared(self) -> str");
    let picked = hov(&ws, &file, &text, at(&text, "picked = choose", 0, 0)).unwrap();
    assert_eq!(picked.signature, "var picked: A | B");
}

#[test]
fn multiple_returns_form_bounded_union_and_skip_none() {
    let ws = temp_ws("multireturn");
    let text = [
        "from typing import Optional",
        "",
        "class A:",
        "    def only_a(self) -> None: ...",
        "class B:",
        "    def only_b(self) -> None: ...",
        "class C:",
        "    def only_c(self) -> None: ...",
        "class D:",
        "    def only_d(self) -> None: ...",
        "",
        "def make_a() -> A: ...",
        "def make_b() -> B: ...",
        "def make_c() -> C: ...",
        "def make_d() -> D: ...",
        "",
        "class Factory:",
        "    def __init__(self):",
        "        self.client = A()",
        "    def pick(self, flag):",
        "        if flag:",
        "            return self.client",
        "        return make_b()",
        "    def same(self, flag):",
        "        if flag:",
        "            return self.client",
        "        return make_a()",
        "    def maybe(self, flag):",
        "        if flag:",
        "            return None",
        "        return make_a()",
        "    def noisy(self, flag):",
        "        if flag:",
        "            return None",
        "        if flag:",
        "            return lambda: 1",
        "        if flag:",
        "            return make_a()",
        "        if flag:",
        "            return make_b()",
        "        if flag:",
        "            return make_c()",
        "        return make_d()",
        "",
        "f = Factory()",
        "f.pick(True).only_a",
        "f.pick(False).only_b",
        "f.same(True).only_a",
        "f.maybe(True).only_a",
        "f.noisy(True).only_a",
        "f.noisy(True).only_b",
        "f.noisy(True).only_c",
        "f.noisy(True).only_d",
        "",
        "x = f.maybe(True)",
        "y = f.pick(True)",
        "x.only_a",
        "y.only_b",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let a_line = line_of(&text, "    def only_a(self) -> None: ...");
    let b_line = line_of(&text, "    def only_b(self) -> None: ...");
    let c_line = line_of(&text, "    def only_c(self) -> None: ...");
    for nth in 0..5 {
        let found = first(&def(&ws, &file, &text, at(&text, ".only_a", nth, 1))).clone();
        assert_eq!((found.kind.as_str(), found.line), ("method", a_line), ".only_a #{}", nth);
    }
    for nth in 0..3 {
        let found = first(&def(&ws, &file, &text, at(&text, ".only_b", nth, 1))).clone();
        assert_eq!((found.kind.as_str(), found.line), ("method", b_line), ".only_b #{}", nth);
    }
    let only_c = first(&def(&ws, &file, &text, at(&text, ".only_c", 0, 1))).clone();
    assert_eq!((only_c.kind.as_str(), only_c.line), ("method", c_line));
    // The fifth distinct return (`make_d`) is beyond the bounded candidate
    // list, so it is not inferred as a precise union member.
    let only_d = def(&ws, &file, &text, at(&text, ".only_d", 0, 1));
    assert!(only_d.locations.is_empty() || only_d.approximate);
    let x = hov(&ws, &file, &text, at(&text, "x = f.maybe", 0, 0)).unwrap();
    assert_eq!(x.signature, "var x: A");
    let y = hov(&ws, &file, &text, at(&text, "y = f.pick", 0, 0)).unwrap();
    assert_eq!(y.signature, "var y: A | B");
}

#[test]
fn async_def_await_async_with_and_async_for() {
    let ws = temp_ws("async");
    let text = [
        "from typing import AsyncIterator, Optional",
        "",
        "class Client:",
        "    def get(self) -> str:",
        "        return ''",
        "",
        "class Session:",
        "    async def __aenter__(self):",
        "        return Client()",
        "    async def __aexit__(self, *args) -> None:",
        "        return None",
        "",
        "async def fetch():",
        "    return Client()",
        "",
        "async def fetch_annotated() -> Client:",
        "    return Client()",
        "",
        "async def maybe() -> Optional[Client]:",
        "    return Client()",
        "",
        "async def stream() -> AsyncIterator[Client]:",
        "    yield Client()",
        "",
        "async def use(session: Session):",
        "    c = await fetch()",
        "    c.get",
        "    d = await fetch_annotated()",
        "    d.get",
        "    e = await maybe()",
        "    e.get",
        "    async with session as active:",
        "        active.get",
        "    async for item in stream():",
        "        item.get",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let get_line = line_of(&text, "    def get(self) -> str:");
    for nth in 0..5 {
        let found = first(&def(&ws, &file, &text, at(&text, ".get", nth, 1))).clone();
        assert_eq!((found.kind.as_str(), found.line), ("method", get_line), ".get #{}", nth);
    }
}

#[test]
fn cross_file_typevar_typeddict_namedtuple_and_attribute_chain() {
    let ws = temp_ws("common");
    write(&ws, "app/__init__.py", "");
    let models = [
        "class User:",
        "    name: str",
        "    def greet(self) -> str:",
        "        return self.name",
        "",
        "class Admin(User):",
        "    level: int",
        "",
    ]
    .join("\n");
    write(&ws, "app/models.py", &models);
    write(
        &ws,
        "app/types.py",
        [
            "from typing import NewType, TypeVar",
            "from .models import User",
            "",
            "T = TypeVar('T', bound=User)",
            "UserId = NewType('UserId', User)",
            "",
        ]
        .join("\n")
        .as_str(),
    );
    let box_src = [
        "from typing import Generic, NamedTuple, NotRequired, TypedDict",
        "from .types import T",
        "",
        "class Box(Generic[T]):",
        "    def __init__(self, value: T):",
        "        self.value = value",
        "    def get(self) -> T:",
        "        return self.value",
        "",
        "class Config(TypedDict):",
        "    host: str",
        "    port: int",
        "    token: NotRequired[str]",
        "",
        "class PartialConfig(Config, total=False):",
        "    debug: bool",
        "",
        "class Point(NamedTuple):",
        "    x: int",
        "    y: int = 0",
        "",
    ]
    .join("\n");
    write(&ws, "app/box.py", &box_src);
    let text = [
        "from .box import Box, Config, PartialConfig, Point",
        "from .models import Admin, User",
        "from .types import UserId",
        "",
        "def use(b: Box, cfg: Config, partial: PartialConfig, point: Point, uid: UserId):",
        "    b.get().name",
        "    b.value.name",
        "    b2 = Box[User]()",
        "    b2.get().name",
        "    cfg.host",
        "    cfg.token",
        "    partial.host",
        "    partial.debug",
        "    point.x",
        "    point.y",
        "    uid.name",
        "    uid.greet()",
        "    p = Point(1, 2)",
        "    p.x",
        "    c = Config(host='x', port=1)",
        "    c.host",
        "",
        "def inherited(admin: Admin):",
        "    admin.name",
        "    admin.greet()",
        "    admin.level",
        "",
        "class LocalClient:",
        "    def __init__(self, user: User):",
        "        self.user = user",
        "    def from_user(self):",
        "        return self.user",
        "",
        "class LocalRepo(LocalClient):",
        "    def chain(self):",
        "        self.alias = self.user",
        "        return self.alias",
        "",
        "def local(repo: LocalRepo):",
        "    repo.user.name",
        "    repo.from_user().name",
        "    repo.chain().name",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app/main.py", &text);
    let models_path = path_key(&ws.join("app/models.py"));
    let box_path = path_key(&ws.join("app/box.py"));
    let name_line = line_of(&models, "name: str");
    let greet_line = line_of(&models, "def greet");
    let level_line = line_of(&models, "level: int");
    let host_line = line_of(&box_src, "    host: str");
    let token_line = line_of(&box_src, "    token: NotRequired[str]");
    let debug_line = line_of(&box_src, "    debug: bool");
    let x_line = line_of(&box_src, "    x: int");
    let y_line = line_of(&box_src, "    y: int = 0");
    let check = |needle: &str, nth: usize, path: &str, line: u32, kind: &str| {
        let result = def(&ws, &file, &text, at(&text, needle, nth, 1));
        assert!(
            !result.locations.is_empty(),
            "{needle} #{nth} resolved to no locations (approximate={})",
            result.approximate
        );
        assert!(
            !result.approximate,
            "{needle} #{nth} fell back to approximate search"
        );
        let found = result.locations[0].clone();
        assert_eq!(
            (slash(&found.path), found.kind.as_str(), found.line),
            (path.to_string(), kind, line),
            "{needle} #{nth}"
        );
    };
    for nth in 0..8 {
        check(".name", nth, &models_path, name_line, "attribute");
    }
    check(".greet", 0, &models_path, greet_line, "method");
    check(".host", 0, &box_path, host_line, "attribute");
    check(".host", 1, &box_path, host_line, "attribute");
    check(".host", 2, &box_path, host_line, "attribute");
    check(".token", 0, &box_path, token_line, "attribute");
    check(".debug", 0, &box_path, debug_line, "attribute");
    check(".x", 0, &box_path, x_line, "attribute");
    check(".x", 1, &box_path, x_line, "attribute");
    check(".y", 0, &box_path, y_line, "attribute");
    check(".greet", 1, &models_path, greet_line, "method");
    check(".level", 0, &models_path, level_line, "attribute");
}

fn write_common_stubs(ws: &Path) -> (String, String, String) {
    let pydantic_main = [
        "from typing import Any, Self",
        "",
        "class BaseModel:",
        "    def model_dump(self, *, by_alias: bool = False, exclude_none: bool = False) -> dict[str, Any]:",
        "        \"\"\"Serialize the model.\"\"\"",
        "        return {}",
        "    def model_copy(self) -> Self:",
        "        return self",
        "    @classmethod",
        "    def model_validate(cls, data: Any) -> Self:",
        "        return cls()",
        "",
    ]
    .join("\n");
    let pydantic_fields = [
        "from typing import Any",
        "",
        "def Field(default: Any = ..., *, description: str = '') -> Any:",
        "    \"\"\"Declare a field.\"\"\"",
        "    return default",
        "",
    ]
    .join("\n");
    let enum_src = [
        "class Enum:",
        "    @property",
        "    def name(self) -> str:",
        "        \"\"\"Member name.\"\"\"",
        "        return self._name_",
        "    @property",
        "    def value(self) -> str:",
        "        \"\"\"Member value.\"\"\"",
        "        return self._value_",
        "",
    ]
    .join("\n");
    write(&ws, "pydantic/__init__.py", "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from .main import BaseModel\n    from .fields import Field\n");
    write(&ws, "pydantic/main.py", &pydantic_main);
    write(&ws, "pydantic/fields.py", &pydantic_fields);
    write(&ws, "enum.py", &enum_src);
    (pydantic_main, pydantic_fields, enum_src)
}

#[test]
fn pydantic_like_models_module_chains_and_classmethods() {
    let ws = temp_ws("pydantic");
    let (pydantic_main, pydantic_fields, _enum_src) = write_common_stubs(&ws);
    let schemas = [
        "import pydantic",
        "",
        "class RequestBodySchema(pydantic.BaseModel):",
        "    pass",
        "",
        "class RequestQuerySchema(pydantic.BaseModel):",
        "    pass",
        "",
    ]
    .join("\n");
    write(&ws, "libs/__init__.py", "");
    write(&ws, "libs/schemas.py", &schemas);
    let models = [
        "from enum import Enum",
        "from typing import Literal, Optional",
        "from pydantic import BaseModel, Field",
        "from libs.schemas import RequestBodySchema, RequestQuerySchema",
        "",
        "class LocationEnum(str, Enum):",
        "    BJ = 'bj'",
        "    SU = 'su'",
        "",
        "class ModelConfig(BaseModel):",
        "    name: str",
        "    temperature: Optional[float] = Field(default=None, description='temperature')",
        "    mode: Literal['fast', 'slow'] = 'fast'",
        "",
        "class Record(RequestBodySchema):",
        "    location: LocationEnum = Field(LocationEnum.BJ, description='region')",
        "    config: Optional[ModelConfig] = Field(default=None)",
        "    tags: list[str] = []",
        "    def describe(self) -> str:",
        "        return self.location.value",
        "    @classmethod",
        "    def create(cls) -> 'Record':",
        "        return cls()",
        "    @classmethod",
        "    def build(cls):",
        "        return cls()",
        "    @classmethod",
        "    def from_config(cls, cfg: ModelConfig):",
        "        return cls(config=cfg)",
        "    @classmethod",
        "    def load(cls, cfg: ModelConfig):",
        "        return cls.from_config(cfg)",
        "    @staticmethod",
        "    def default_config() -> ModelConfig:",
        "        return ModelConfig(name='default')",
        "",
    ]
    .join("\n");
    write(&ws, "services/__init__.py", "");
    write(&ws, "services/models.py", &models);
    write(
        &ws,
        "services/helpers.py",
        "from services.models import Record\n\ndef make_record() -> Record:\n    return Record()\n",
    );
    let text = [
        "import pydantic",
        "import services.models as models",
        "from pydantic import BaseModel, Field",
        "from libs.schemas import RequestBodySchema",
        "from services import helpers",
        "from services.models import LocationEnum, ModelConfig, Record",
        "from typing import Optional",
        "",
        "def use(record: Record, cfg: Optional[ModelConfig], base: RequestBodySchema):",
        "    record.location",
        "    record.location.value",
        "    record.config.name",
        "    record.config.model_dump",
        "    record.model_dump",
        "    record.model_dump(by_alias=True)",
        "    record.tags",
        "    base.model_dump",
        "    pydantic.BaseModel",
        "    pydantic.Field",
        "    models.Record",
        "    models.ModelConfig",
        "    helpers.make_record().model_dump",
        "    Record.create",
        "    Record.create().config.name",
        "    Record.build",
        "    Record.build().config.name",
        "    Record.from_config",
        "    Record.from_config(cfg).location.value",
        "    Record.load",
        "    Record.load(cfg).config.name",
        "    Record.default_config",
        "    Record.default_config().name",
        "    Record.model_validate",
        "    Record.model_validate({}).config.name",
        "",
    ]
    .join("\n");
    let file = write(&ws, "app.py", &text);
    let main_path = path_key(&ws.join("pydantic/main.py"));
    let fields_path = path_key(&ws.join("pydantic/fields.py"));
    let enum_path = path_key(&ws.join("enum.py"));
    let models_path = path_key(&ws.join("services/models.py"));
    let schemas_path = path_key(&ws.join("libs/schemas.py"));
    let model_dump = line_of(&pydantic_main, "def model_dump");
    let model_validate = line_of(&pydantic_main, "def model_validate");
    let field_line = line_of(&pydantic_fields, "def Field");
    let enum_value = line_of(&_enum_src, "def value");
    let check = |needle: &str, delta: usize, path: &str, line: u32, kind: &str| {
        let result = def(&ws, &file, &text, at(&text, needle, 0, delta));
        assert!(
            !result.locations.is_empty(),
            "{needle} resolved to no locations (approximate={})",
            result.approximate
        );
        assert!(!result.approximate, "{needle} fell back to approximate search");
        let found = &result.locations[0];
        assert_eq!(
            (slash(&found.path), found.kind.as_str(), found.line),
            (path.to_string(), kind, line),
            "{needle}"
        );
    };
    check("record.location", 7, &models_path, line_of(&models, "location: LocationEnum"), "attribute");
    check("record.location.value", 16, &enum_path, enum_value, "property");
    check("record.config.name", 14, &models_path, line_of(&models, "name: str"), "attribute");
    check("record.config.model_dump", 14, &main_path, model_dump, "method");
    check("record.model_dump", 7, &main_path, model_dump, "method");
    check("base.model_dump", 5, &main_path, model_dump, "method");
    check("record.tags", 7, &models_path, line_of(&models, "tags: list[str]"), "attribute");
    check("pydantic.BaseModel", 9, &main_path, line_of(&pydantic_main, "class BaseModel"), "class");
    check("pydantic.Field", 9, &fields_path, field_line, "function");
    check("models.Record", 7, &models_path, line_of(&models, "class Record"), "class");
    check("models.ModelConfig", 7, &models_path, line_of(&models, "class ModelConfig"), "class");
    check("helpers.make_record().model_dump", 22, &main_path, model_dump, "method");
    check("Record.create", 7, &models_path, line_of(&models, "def create"), "method");
    check("Record.create().config.name", 23, &models_path, line_of(&models, "name: str"), "attribute");
    check("Record.build", 7, &models_path, line_of(&models, "def build"), "method");
    check("Record.build().config.name", 22, &models_path, line_of(&models, "name: str"), "attribute");
    check("Record.from_config", 7, &models_path, line_of(&models, "def from_config"), "method");
    check("Record.from_config(cfg).location.value", 33, &enum_path, enum_value, "property");
    check("Record.load", 7, &models_path, line_of(&models, "def load"), "method");
    check("Record.load(cfg).config.name", 24, &models_path, line_of(&models, "name: str"), "attribute");
    check("Record.default_config", 7, &models_path, line_of(&models, "def default_config"), "method");
    check("Record.default_config().name", 24, &models_path, line_of(&models, "name: str"), "attribute");
    check("Record.model_validate", 7, &main_path, model_validate, "method");
    check("Record.model_validate({}).config.name", 33, &models_path, line_of(&models, "name: str"), "attribute");
    // Keyword args on an imported method still resolve to a param entry.
    let keyword = hov(&ws, &file, &text, at(&text, "record.model_dump(by_alias=True)", 0, 19)).unwrap();
    assert_eq!(keyword.name, "by_alias");
    assert_eq!(keyword.kind, "param");
    let _ = schemas_path;
}

#[test]
fn enum_members_iteration_and_custom_attributes() {
    let ws = temp_ws("enum");
    write_common_stubs(&ws);
    let models = [
        "from enum import Enum",
        "",
        "class LocationEnum(str, Enum):",
        "    \"\"\"Region.\"\"\"",
        "    BJ = 'bj'",
        "    SU = 'su'",
        "",
        "class ComponentEnum(Enum):",
        "    \"\"\"Converter kinds.\"\"\"",
        "    WORD = ('word', 'docx')",
        "    PDF = ('pdf', 'pdf')",
        "    def __init__(self, kind: str, suffix: str):",
        "        self.kind = kind",
        "        self.suffix = suffix",
        "    @staticmethod",
        "    def find(kind: str):",
        "        for item in ComponentEnum:",
        "            if item.kind == kind:",
        "                return item",
        "        return None",
        "",
    ]
    .join("\n");
    write(&ws, "models.py", &models);
    let text = [
        "from models import ComponentEnum, LocationEnum",
        "",
        "def use():",
        "    LocationEnum.BJ",
        "    LocationEnum.BJ.value",
        "    LocationEnum.BJ.name",
        "    for location in LocationEnum:",
        "        location.value",
        "    for item in ComponentEnum:",
        "        item.kind",
        "        item.suffix",
        "    ComponentEnum.find('x').kind",
        "    ComponentEnum['WORD'].suffix",
        "",
    ]
    .join("\n");
    let file = write(&ws, "main.py", &text);
    let models_path = path_key(&ws.join("models.py"));
    let enum_path = path_key(&ws.join("enum.py"));
    let value_line = line_of(&std::fs::read_to_string(ws.join("enum.py")).unwrap(), "def value");
    let name_line = line_of(&std::fs::read_to_string(ws.join("enum.py")).unwrap(), "def name");
    let check = |needle: &str, delta: usize, path: &str, line: u32, kind: &str| {
        let result = def(&ws, &file, &text, at(&text, needle, 0, delta));
        assert!(
            !result.locations.is_empty(),
            "{needle} resolved to no locations (approximate={})",
            result.approximate
        );
        assert!(!result.approximate, "{needle} fell back to approximate search");
        let found = &result.locations[0];
        assert_eq!(
            (slash(&found.path), found.kind.as_str(), found.line),
            (path.to_string(), kind, line),
            "{needle}"
        );
    };
    check("LocationEnum.BJ", 13, &models_path, line_of(&models, "BJ = 'bj'"), "attribute");
    check("LocationEnum.BJ.value", 16, &enum_path, value_line, "property");
    check("LocationEnum.BJ.name", 16, &enum_path, name_line, "property");
    check("location.value", 9, &enum_path, value_line, "property");
    check("item.kind", 5, &models_path, line_of(&models, "self.kind = kind"), "attribute");
    check("item.suffix", 5, &models_path, line_of(&models, "self.suffix = suffix"), "attribute");
    check("ComponentEnum.find('x').kind", 24, &models_path, line_of(&models, "self.kind = kind"), "attribute");
    check("ComponentEnum['WORD'].suffix", 22, &models_path, line_of(&models, "self.suffix = suffix"), "attribute");
    let hover = hov(&ws, &file, &text, at(&text, "LocationEnum.BJ", 0, 13)).unwrap();
    assert_eq!(hover.signature, "attribute BJ: LocationEnum");
}
