//! Declaration scanner for TypeScript and JavaScript.
//!
//! A loose recursive walk over the token list (no type checking, no full
//! expression grammar). It records what navigation needs: declarations with
//! their name tokens, type annotations, initializers and members; lexical
//! scopes and the names they bind; import and export forms (ES modules,
//! export =, import = require and CommonJS require/exports); the token ranges
//! that are in type position; and which identifiers are property keys rather
//! than references.

use super::lex::{self, Jsx, Tok, Token};
use std::collections::HashMap;

pub const NONE: u32 = u32::MAX;

/// Declaration spaces a name occupies.
pub const VALUE: u8 = 1;
pub const TYPE: u8 = 2;
pub const NAMESPACE: u8 = 4;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Function,
    Class,
    Interface,
    TypeAlias,
    Enum,
    EnumMember,
    Namespace,
    /// declare module "name" { ... }
    AmbientModule,
    Var,
    Let,
    Const,
    Param,
    TypeParam,
    Method,
    Property,
    Getter,
    Setter,
    Constructor,
    Import,
    /// export default <expression>
    ExportDefault,
    CatchVar,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::Function => "function",
            Kind::Class => "class",
            Kind::Interface => "interface",
            Kind::TypeAlias => "type",
            Kind::Enum => "enum",
            Kind::EnumMember => "enum member",
            Kind::Namespace => "namespace",
            Kind::AmbientModule => "module",
            Kind::Var => "var",
            Kind::Let => "let",
            Kind::Const => "const",
            Kind::Param => "parameter",
            Kind::TypeParam => "type parameter",
            Kind::Method => "method",
            Kind::Property => "property",
            Kind::Getter => "getter",
            Kind::Setter => "setter",
            Kind::Constructor => "constructor",
            Kind::Import => "import",
            Kind::ExportDefault => "default export",
            Kind::CatchVar => "catch variable",
        }
    }

    pub fn is_member(self) -> bool {
        matches!(
            self,
            Kind::Method
                | Kind::Property
                | Kind::Getter
                | Kind::Setter
                | Kind::Constructor
                | Kind::EnumMember
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Imported {
    Named(String),
    Default,
    /// import * as ns
    Namespace,
    /// import x = require("m"), const x = require("m")
    Require,
    /// import x = A.B (token range of the entity name)
    Entity(u32, u32),
}

// Token positions are kept for callers that report them.
#[allow(dead_code)]
#[derive(Clone, Debug)]
pub struct ImportInfo {
    pub spec: String,
    pub spec_tok: u32,
    pub what: Imported,
    pub type_only: bool,
}

#[derive(Clone, Debug)]
pub struct Decl {
    pub name: String,
    /// Name token; for anonymous default exports the default keyword.
    pub name_tok: u32,
    pub kind: Kind,
    /// First token of the statement or member (export, decorators, modifiers).
    pub stmt_tok: u32,
    /// First token of the declaration proper (after export/declare/modifiers).
    pub start_tok: u32,
    /// Exclusive end of the declared head: before a body, initializer or the
    /// members of a class/interface.
    pub head_end: u32,
    /// Type annotation token range [a, b).
    pub ty: Option<(u32, u32)>,
    /// Annotation of the binding pattern a destructured parameter belongs to
    /// (`{ a }: Props`): the pattern type, not the type of the bound name.
    pub pattern_ty: Option<(u32, u32)>,
    /// Initializer expression of a destructured declaration (`const { a } =
    /// expr`), kept separately from `init` so hover keeps showing the binding.
    pub destructure_init: Option<(u32, u32)>,
    /// Iterable expression of a `for (const x of expr)` binding.
    pub for_of: Option<(u32, u32)>,
    /// Initializer token range [a, b); for type aliases the aliased type.
    pub init: Option<(u32, u32)>,
    /// extends (false) / implements (true) clauses as token ranges.
    pub heritage: Vec<(bool, u32, u32)>,
    pub container: u32,
    pub members: Vec<u32>,
    /// Scope the name is bound in (NONE for members).
    pub scope: u32,
    /// Scope opened by the declaration (function, class, namespace), or NONE.
    pub body_scope: u32,
    pub exported: bool,
    pub default: bool,
    pub is_static: bool,
    pub ns: u8,
    pub import: Option<ImportInfo>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ScopeKind {
    Module,
    Function,
    Arrow,
    Block,
    Class,
    Namespace,
}

#[derive(Clone, Debug)]
pub struct Scope {
    /// Byte range.
    pub start: u32,
    pub end: u32,
    pub parent: u32,
    pub kind: ScopeKind,
    /// Declaration that opened it (function, class, namespace), or NONE.
    pub owner: u32,
    pub bindings: Vec<u32>,
    /// Explicit `return` expressions (or an arrow's expression body) of the
    /// function this scope belongs to, as token ranges [a, b).
    pub returns: Vec<(u32, u32)>,
}

// Token positions are kept for callers that report them.
#[allow(dead_code)]
#[derive(Clone, Debug)]
pub enum ExportWhat {
    /// A local name (resolved in the container scope).
    Local(String, u32),
    /// A declaration created for the export (CommonJS exports.x = ...).
    Decl(u32),
    /// export { name as x } from "m"; name "*" for export * as x.
    ReExport {
        spec: String,
        spec_tok: u32,
        name: String,
        name_tok: u32,
    },
    /// export * from "m"
    Star { spec: String, spec_tok: u32 },
}

// Token positions are kept for callers that report them.
#[allow(dead_code)]
#[derive(Clone, Debug)]
pub struct Export {
    /// Exported name; "default"; "=" for export = / module.exports =.
    pub name: String,
    pub name_tok: u32,
    /// Owning ambient module or namespace declaration; NONE for the file.
    pub container: u32,
    pub what: ExportWhat,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    None,
    /// Declaration name (index into decls).
    Decl(u32),
    /// Property key of an object literal or type member that is not a declaration we record.
    Key,
    /// Name after . or ?.
    Member,
    /// A plain identifier reference.
    Ref,
    /// Module specifier string of an import, export or require.
    Spec,
    /// Name in an export { a as b } list (index into exports).
    ExportName(u32),
}

#[allow(dead_code)]
pub struct FileModel {
    pub text: String,
    pub tokens: Vec<Token>,
    pub brackets: Vec<u32>,
    pub comments: Vec<(u32, u32)>,
    pub decls: Vec<Decl>,
    pub scopes: Vec<Scope>,
    /// Scope opened at a token's start byte (functions, arrows, classes, ...).
    pub scope_at_start: HashMap<u32, u32>,
    pub exports: Vec<Export>,
    pub roles: Vec<Role>,
    pub type_pos: Vec<bool>,
    pub line_starts: Vec<u32>,
    pub dts: bool,
    pub jsx: bool,
    /// Declaration index of every token that names an import binding or
    /// an export specifier's local side.
    pub tok_decl: HashMap<u32, u32>,
    /// Has top-level import/export syntax (otherwise its top-level names
    /// are global, as in lib.d.ts or a global .d.ts).
    pub is_module: bool,
    /// Targets of /// <reference path|types|lib="..." /> directives.
    pub references: Vec<(String, String)>,
    /// `export as namespace X` names: the module doubles as a UMD global.
    pub umd_namespaces: Vec<String>,
}

/// Words that never name a binding (contextual keywords such as type,
/// as or of stay identifiers).
const RESERVED: &[&str] = &[
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "import",
    "in",
    "instanceof",
    "new",
    "null",
    "return",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
    "with",
    "yield",
    "let",
    "static",
    "implements",
    "package",
    "private",
    "protected",
    "public",
    "await",
    "undefined",
    "keyof",
    "readonly",
    "infer",
    "unique",
    "is",
    "asserts",
    "satisfies",
    "as",
    "declare",
    "abstract",
    "override",
    "accessor",
];

/// Statement keywords that end an expression when they start a new line.
const STMT_KEYWORDS: &[&str] = &[
    "const",
    "let",
    "var",
    "if",
    "for",
    "while",
    "do",
    "return",
    "throw",
    "try",
    "switch",
    "import",
    "export",
    "interface",
    "enum",
    "declare",
    "break",
    "continue",
    "namespace",
];

const MODIFIERS: &[&str] = &[
    "public",
    "private",
    "protected",
    "readonly",
    "static",
    "abstract",
    "override",
    "declare",
    "accessor",
    "async",
    "export",
    "default",
];

pub fn is_reserved(word: &str) -> bool {
    RESERVED.contains(&word)
}

#[derive(Clone, Copy, PartialEq)]
enum Stop {
    /// Stop at a top-level comma too (initializers, arguments, arrow bodies).
    Single,
    /// Like Single, and a new line after a complete operand ends a class
    /// property initializer.
    Member,
    /// Commas belong to the expression.
    All,
}

struct S<'a> {
    src: &'a str,
    t: &'a [Token],
    br: &'a [u32],
    n: usize,
    decls: Vec<Decl>,
    scopes: Vec<Scope>,
    exports: Vec<Export>,
    type_ranges: Vec<(u32, u32)>,
    keys: Vec<bool>,
    specs: Vec<u32>,
    export_names: Vec<(u32, u32)>,
    tok_decl: HashMap<u32, u32>,
    dts: bool,
    js: bool,
    umd: Vec<String>,
}

pub fn scan(text: String, jsx: bool, dts: bool, js: bool) -> FileModel {
    let lexed = lex::lex(&text, jsx);
    let brackets = lex::match_brackets(&text, &lexed.tokens);
    let n = lexed.tokens.len();
    let mut s = S {
        src: &text,
        t: &lexed.tokens,
        br: &brackets,
        n,
        decls: Vec::new(),
        scopes: Vec::new(),
        exports: Vec::new(),
        type_ranges: Vec::new(),
        keys: vec![false; n],
        specs: Vec::new(),
        export_names: Vec::new(),
        tok_decl: HashMap::new(),
        dts,
        js,
        umd: Vec::new(),
    };
    s.scopes.push(Scope {
        start: 0,
        end: text.len() as u32,
        parent: NONE,
        kind: ScopeKind::Module,
        owner: NONE,
        bindings: Vec::new(),
        returns: Vec::new(),
    });
    s.stmts(0, n, 0, 0);
    let mut roles = vec![Role::None; n];
    let mut type_pos = vec![false; n];
    for &(a, b) in &s.type_ranges {
        for flag in type_pos
            .iter_mut()
            .take((b as usize).min(n))
            .skip(a as usize)
        {
            *flag = true;
        }
    }
    for i in 0..n {
        let t = s.t[i];
        if t.kind != Tok::Ident && t.kind != Tok::PrivateName {
            continue;
        }
        let word = s.tx(i);
        let after_dot = i > 0 && matches!(s.tx(i - 1), "." | "?.") && s.t[i - 1].kind == Tok::Punct;
        roles[i] = if after_dot {
            Role::Member
        } else if t.kind == Tok::PrivateName || s.keys[i] || t.jsx == Jsx::Attr {
            Role::Key
        } else if is_reserved(word) && !(type_pos[i] && word == "undefined") {
            Role::None
        } else {
            Role::Ref
        };
    }
    for (idx, d) in s.decls.iter().enumerate() {
        let shorthand = d.kind == Kind::Property && d.init == Some((d.name_tok, d.name_tok + 1));
        if (d.name_tok as usize) < n && d.kind != Kind::ExportDefault && !shorthand {
            roles[d.name_tok as usize] = Role::Decl(idx as u32);
        }
    }
    for &tok in &s.specs {
        roles[tok as usize] = Role::Spec;
    }
    for &(tok, export) in &s.export_names {
        roles[tok as usize] = Role::ExportName(export);
    }
    let is_module = s.exports.iter().any(|e| e.container == NONE)
        || s.scopes[0].bindings.iter().any(|&b| {
            let d = &s.decls[b as usize];
            d.exported
                || d.kind == Kind::Import
                    && d.import
                        .as_ref()
                        .is_some_and(|i| !matches!(i.what, Imported::Entity(..)) && !s.js)
        });
    let mut references = Vec::new();
    for &(a, b) in &lexed.comments {
        let c = &text[a as usize..b as usize];
        if let Some(rest) = c.strip_prefix("///") {
            let rest = rest.trim();
            if let Some(r) = rest.strip_prefix("<reference") {
                for kind in ["path", "types", "lib"] {
                    let key = format!("{kind}=");
                    if let Some(p) = r.find(&key) {
                        let v = r[p + key.len()..].trim_start();
                        let q = v.chars().next().unwrap_or('"');
                        if let Some(end) = v[1..].find(q) {
                            references.push((kind.to_string(), v[1..1 + end].to_string()));
                        }
                    }
                }
            }
        }
    }
    let mut scope_at_start = HashMap::new();
    for (i, sc) in s.scopes.iter().enumerate() {
        scope_at_start.entry(sc.start).or_insert(i as u32);
    }
    let (decls, scopes, exports, tok_decl, umd_namespaces) =
        (s.decls, s.scopes, s.exports, s.tok_decl, s.umd);
    let mut line_starts = vec![0u32];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            line_starts.push(i as u32 + 1);
        }
    }
    FileModel {
        text,
        tokens: lexed.tokens,
        brackets,
        comments: lexed.comments,
        decls,
        scopes,
        scope_at_start,
        exports,
        roles,
        type_pos,
        line_starts,
        dts,
        jsx,
        tok_decl,
        is_module,
        references,
        umd_namespaces,
    }
}

impl<'a> S<'a> {
    fn tx(&self, i: usize) -> &'a str {
        if i >= self.n {
            return "";
        }
        &self.src[self.t[i].start as usize..self.t[i].end as usize]
    }

    /// Token i is the code identifier or punctuator s.
    fn is(&self, i: usize, s: &str) -> bool {
        i < self.n && matches!(self.t[i].kind, Tok::Ident | Tok::Punct) && self.tx(i) == s
    }

    fn ident(&self, i: usize) -> bool {
        i < self.n && self.t[i].kind == Tok::Ident
    }

    /// An identifier usable as a binding name.
    fn name(&self, i: usize) -> bool {
        self.ident(i) && !is_reserved(self.tx(i))
    }

    fn close(&self, i: usize) -> usize {
        match self.br.get(i) {
            Some(&c) if c != NONE && c as usize > i => c as usize,
            _ => self.n,
        }
    }

    fn str_value(&self, i: usize) -> String {
        let s = self.tx(i);
        if s.len() >= 2 {
            s[1..s.len() - 1].to_string()
        } else {
            String::new()
        }
    }

    fn new_scope(
        &mut self,
        kind: ScopeKind,
        from: usize,
        to: usize,
        parent: u32,
        owner: u32,
    ) -> u32 {
        let start = self
            .t
            .get(from)
            .map(|t| t.start)
            .unwrap_or(self.src.len() as u32);
        let end = if to >= self.n {
            self.src.len() as u32
        } else {
            self.t[to].end
        };
        self.scopes.push(Scope {
            start,
            end,
            parent,
            kind,
            owner,
            bindings: Vec::new(),
            returns: Vec::new(),
        });
        (self.scopes.len() - 1) as u32
    }

    fn decl(&self, name_tok: usize, kind: Kind, stmt_tok: usize, ns: u8) -> Decl {
        Decl {
            name: self.tx(name_tok).to_string(),
            name_tok: name_tok as u32,
            kind,
            stmt_tok: stmt_tok as u32,
            start_tok: stmt_tok as u32,
            head_end: name_tok as u32 + 1,
            ty: None,
            pattern_ty: None,
            destructure_init: None,
            for_of: None,
            init: None,
            heritage: Vec::new(),
            container: NONE,
            members: Vec::new(),
            scope: NONE,
            body_scope: NONE,
            exported: false,
            default: false,
            is_static: false,
            ns,
            import: None,
        }
    }

    fn add(&mut self, d: Decl, bind: u32) -> u32 {
        let idx = self.decls.len() as u32;
        let mut d = d;
        if bind != NONE {
            d.scope = bind;
            self.scopes[bind as usize].bindings.push(idx);
        }
        self.decls.push(d);
        idx
    }

    fn add_member(&mut self, owner: u32, mut d: Decl) -> u32 {
        d.container = owner;
        let idx = self.add(d, NONE);
        if owner != NONE {
            self.decls[owner as usize].members.push(idx);
        }
        idx
    }

    /// The nearest function (or module) scope, where var and function
    /// declarations live.
    fn hoist(&self, mut scope: u32) -> u32 {
        loop {
            let s = &self.scopes[scope as usize];
            if matches!(
                s.kind,
                ScopeKind::Function | ScopeKind::Arrow | ScopeKind::Module | ScopeKind::Namespace
            ) || s.parent == NONE
            {
                return scope;
            }
            scope = s.parent;
        }
    }

    /// Skip decorators (@a.b(...)) starting at i.
    fn decorators(&self, mut i: usize, end: usize) -> usize {
        while i < end && self.is(i, "@") {
            i += 1;
            while i < end && (self.ident(i) || self.is(i, ".")) {
                i += 1;
            }
            if self.is(i, "(") {
                i = self.close(i) + 1;
            }
        }
        i
    }

    fn stmts(&mut self, mut i: usize, end: usize, scope: u32, fscope: u32) {
        while i < end {
            let next = self.stmt(i, end, scope, fscope);
            i = if next <= i { i + 1 } else { next };
        }
    }

    /// One statement at i; returns the index after it.
    fn stmt(&mut self, i: usize, end: usize, scope: u32, fscope: u32) -> usize {
        let before = self.decls.len();
        let next = self.stmt_inner(i, end, scope, fscope, i);
        // Declarations directly bound in this scope by an export statement.
        if self.is(i, "export") {
            for d in &mut self.decls[before..] {
                if d.scope == scope
                    || d.kind == Kind::Namespace && d.container == NONE && d.scope == scope
                {
                    d.exported = true;
                    d.stmt_tok = i as u32;
                }
            }
        }
        next
    }

    fn stmt_inner(&mut self, i: usize, end: usize, scope: u32, fscope: u32, st: usize) -> usize {
        let w = self.tx(i);
        if self.t[i].kind == Tok::Punct {
            return match w {
                ";" => i + 1,
                "{" => {
                    let c = self.close(i);
                    let s = self.new_scope(ScopeKind::Block, i, c, scope, NONE);
                    self.stmts(i + 1, c.min(end), s, fscope);
                    c + 1
                }
                "@" => self.decorators(i, end),
                _ => self.expr_stmt(i, end, scope, fscope),
            };
        }
        if self.t[i].kind != Tok::Ident {
            return self.expr_stmt(i, end, scope, fscope);
        }
        let same_line = |k: usize| k < self.n && !self.t[k].nl_before;
        match w {
            "import" if !self.is(i + 1, "(") && !self.is(i + 1, ".") => {
                self.import(i, end, scope, st)
            }
            "export" => self.export(i, end, scope, fscope),
            "declare" if self.ident(i + 1) && same_line(i + 1) => {
                if self.is(i + 1, "global") {
                    let c = self.close(i + 2);
                    let s = self.new_scope(ScopeKind::Namespace, i, c, scope, NONE);
                    self.stmts(i + 3, c.min(end), s, s);
                    return c + 1;
                }
                self.stmt_inner(i + 1, end, scope, fscope, st)
            }
            "abstract" if self.is(i + 1, "class") => {
                self.class(i + 1, end, scope, fscope, false, st)
            }
            "async" if self.is(i + 1, "function") && same_line(i + 1) => {
                self.function(i + 1, end, scope, false, st)
            }
            "function" => self.function(i, end, scope, false, st),
            "class" => self.class(i, end, scope, fscope, false, st),
            "interface" if self.name(i + 1) => self.interface(i, end, scope, st),
            "type" if self.name(i + 1) && (self.is(i + 2, "=") || self.is(i + 2, "<")) => {
                self.type_alias(i, end, scope, st)
            }
            "enum" if self.name(i + 1) => self.enum_decl(i, end, scope, st),
            "const" if self.is(i + 1, "enum") => self.enum_decl(i + 1, end, scope, st),
            "namespace" | "module"
                if same_line(i + 1) && (self.name(i + 1) || self.t[i + 1].kind == Tok::Str) =>
            {
                self.namespace(i, end, scope, st)
            }
            "const" | "let" | "var" | "using"
                if self.name(i + 1) || self.is(i + 1, "{") || self.is(i + 1, "[") =>
            {
                self.var_decl(i, end, scope, fscope, st)
            }
            "await" if self.is(i + 1, "using") => self.var_decl(i + 1, end, scope, fscope, st),
            "for" => {
                let mut j = i + 1;
                if self.is(j, "await") {
                    j += 1;
                }
                if !self.is(j, "(") {
                    return j;
                }
                let c = self.close(j);
                let body_end = self.stmt_end_guess(c + 1, end);
                let s = self.new_scope(ScopeKind::Block, i, body_end, scope, NONE);
                let k = j + 1;
                if matches!(self.tx(k), "const" | "let" | "var")
                    && (self.name(k + 1) || self.is(k + 1, "{") || self.is(k + 1, "["))
                {
                    let kind = match self.tx(k) {
                        "const" => Kind::Const,
                        "let" => Kind::Let,
                        _ => Kind::Var,
                    };
                    let bind = if kind == Kind::Var {
                        self.hoist(scope)
                    } else {
                        s
                    };
                    let (after, ds) = self.pattern(k + 1, c, bind, kind, k);
                    if self.is(after, "of") {
                        let v = after + 1;
                        let e = self.expr(v, c, s, fscope, Stop::All);
                        for &d in &ds {
                            self.decls[d as usize].for_of = Some((v as u32, e as u32));
                        }
                    } else {
                        self.expr(after, c, s, fscope, Stop::All);
                    }
                } else {
                    self.expr(k, c, s, fscope, Stop::All);
                }
                let next = self.stmt(c + 1, end, s, fscope);
                next.max(c + 1)
            }
            "catch" => {
                if !self.is(i + 1, "(") {
                    return i + 1;
                }
                let c = self.close(i + 1);
                let body = c + 1;
                let body_close = if self.is(body, "{") {
                    self.close(body)
                } else {
                    c
                };
                let s = self.new_scope(ScopeKind::Block, i, body_close, scope, NONE);
                let (after, decls) = self.pattern(i + 2, c, s, Kind::CatchVar, i + 1);
                if self.is(after, ":") {
                    let te = self.type_(after + 1, c, false);
                    for d in decls {
                        self.decls[d as usize].ty = Some((after as u32 + 1, te as u32));
                    }
                }
                if self.is(body, "{") {
                    self.stmts(body + 1, body_close, s, fscope);
                    return body_close + 1;
                }
                c + 1
            }
            "if" | "while" | "switch" | "with" if self.is(i + 1, "(") => {
                let c = self.close(i + 1);
                self.expr(i + 2, c, scope, fscope, Stop::All);
                c + 1
            }
            "else" | "do" | "try" | "finally" | "break" | "continue" | "debugger" => i + 1,
            "return" => {
                let v = i + 1;
                if v < end
                    && !self.is(v, ";")
                    && !self.is(v, "}")
                    && !self.t[v].nl_before
                {
                    let e = self.expr(v, end, scope, fscope, Stop::All);
                    if e > v && fscope != NONE {
                        let sk = self.scopes[fscope as usize].kind;
                        if matches!(sk, ScopeKind::Function | ScopeKind::Arrow) {
                            self.scopes[fscope as usize]
                                .returns
                                .push((v as u32, e as u32));
                        }
                    }
                    if self.is(e, ";") {
                        e + 1
                    } else {
                        e.max(i + 1)
                    }
                } else if self.is(v, ";") {
                    v + 1
                } else {
                    v
                }
            }
            "throw" => self.expr_stmt(i + 1, end, scope, fscope),
            "case" => {
                // case <expr>: the colon ends the label (a ? b : c inside is skipped).
                let mut j = i + 1;
                let mut ternary = 0;
                while j < end {
                    match self.tx(j) {
                        "(" | "[" | "{" if self.t[j].kind == Tok::Punct => j = self.close(j),
                        "?" => ternary += 1,
                        ":" if ternary == 0 => break,
                        ":" => ternary -= 1,
                        _ => {}
                    }
                    j += 1;
                }
                self.expr(i + 1, j.min(end), scope, fscope, Stop::All);
                j + 1
            }
            "default" if self.is(i + 1, ":") => i + 2,
            _ if self.is(i + 1, ":") && self.name(i) && !self.is(i + 2, ":") => i + 2,
            _ => match self.cjs_assign(i, end, scope, fscope) {
                Some(next) => next,
                None => self.expr_stmt(i, end, scope, fscope),
            },
        }
    }

    fn expr_stmt(&mut self, i: usize, end: usize, scope: u32, fscope: u32) -> usize {
        let j = self.expr(i, end, scope, fscope, Stop::All);
        if self.is(j, ";") {
            j + 1
        } else {
            j.max(i + 1)
        }
    }

    /// Last token index of the statement starting at i (for scope ranges).
    fn stmt_end_guess(&self, i: usize, end: usize) -> usize {
        if self.is(i, "{") {
            return self.close(i);
        }
        let mut j = i;
        while j < end {
            if self.is(j, ";") {
                return j;
            }
            if matches!(self.tx(j), "(" | "[" | "{") {
                j = self.close(j);
            } else if self.is(j, "}") || self.is(j, ")") {
                return j.saturating_sub(1);
            }
            j += 1;
        }
        end.saturating_sub(1)
    }

    /// Whether the token before i ends an operand (so / and < are operators).
    fn operand_before(&self, i: usize) -> bool {
        if i == 0 {
            return false;
        }
        let p = self.t[i - 1];
        match p.kind {
            Tok::Ident => !matches!(
                self.tx(i - 1),
                "return"
                    | "typeof"
                    | "case"
                    | "new"
                    | "in"
                    | "of"
                    | "await"
                    | "yield"
                    | "void"
                    | "delete"
                    | "throw"
                    | "else"
                    | "do"
            ),
            Tok::Punct => {
                matches!(self.tx(i - 1), ")" | "]" | "}") && p.jsx == Jsx::Code
                    || p.jsx == Jsx::Tag && self.tx(i - 1) == ">"
            }
            _ => true,
        }
    }

    /// Walk an expression from i; returns the index of the stop token.
    fn expr(&mut self, mut i: usize, end: usize, scope: u32, fscope: u32, stop: Stop) -> usize {
        let first = i;
        while i < end {
            let t = self.t[i];
            let w = self.tx(i);
            if t.kind == Tok::Punct && t.jsx == Jsx::Code {
                match w {
                    ";" => return i,
                    "," if stop != Stop::All => return i,
                    ")" | "]" | "}" => return i,
                    _ => {}
                }
            }
            if i > first
                && stop == Stop::Member
                && t.nl_before
                && self.operand_before(i)
                && (matches!(t.kind, Tok::Ident | Tok::PrivateName) || matches!(w, "[" | "@" | "*"))
            {
                return i;
            }
            if i > first && t.nl_before && t.kind == Tok::Ident && self.operand_before(i) {
                if STMT_KEYWORDS.contains(&w)
                    || matches!(w, "function" | "class")
                    || w == "type" && self.name(i + 1)
                    || w == "async" && self.is(i + 1, "function")
                {
                    return i;
                }
            }
            let after_dot = i > 0 && (self.is(i - 1, ".") || self.is(i - 1, "?."));
            if t.kind == Tok::Ident && !after_dot {
                match w {
                    "function" => {
                        i = self.function(i, end, scope, true, i);
                        continue;
                    }
                    "class" => {
                        i = self.class(i, end, scope, fscope, true, i);
                        continue;
                    }
                    "async" if self.is(i + 1, "function") && !self.t[i + 1].nl_before => {
                        i = self.function(i + 1, end, scope, true, i);
                        continue;
                    }
                    "async" if self.name(i + 1) && self.is(i + 2, "=>") => {
                        i = self.arrow(i + 1, end, scope, stop);
                        continue;
                    }
                    "async" if self.is(i + 1, "(") && self.is_arrow(i + 1) => {
                        i = self.arrow(i + 1, end, scope, stop);
                        continue;
                    }
                    "as" | "satisfies" if self.operand_before(i) => {
                        if self.is(i + 1, "const") {
                            i += 2;
                        } else {
                            i = self.type_(i + 1, end, false);
                        }
                        continue;
                    }
                    _ if self.is(i + 1, "=>") && self.name(i) => {
                        i = self.arrow(i, end, scope, stop);
                        continue;
                    }
                    _ if self.is(i + 1, "<") && t.jsx == Jsx::Code && !self.is_reserved_word(i) => {
                        if let Some(c) = self.type_args(i + 1) {
                            self.type_ranges.push((i as u32 + 1, c as u32 + 1));
                            self.mark_type_keys(i + 2, c);
                            i = c + 1;
                            continue;
                        }
                    }
                    _ => {}
                }
            }
            if t.kind == Tok::Punct {
                match w {
                    "(" if t.jsx == Jsx::Code => {
                        if self.is_arrow(i) {
                            i = self.arrow(i, end, scope, stop);
                        } else {
                            let c = self.close(i);
                            self.expr_list(i + 1, c, scope, fscope);
                            i = c + 1;
                        }
                        continue;
                    }
                    "[" => {
                        let c = self.close(i);
                        self.expr_list(i + 1, c, scope, fscope);
                        i = c + 1;
                        continue;
                    }
                    "{" if t.jsx == Jsx::Attr => {
                        let c = self.close(i);
                        self.expr_list(i + 1, c, scope, fscope);
                        i = c + 1;
                        continue;
                    }
                    "{" => {
                        i = self.object(i, scope, fscope, NONE) + 1;
                        continue;
                    }
                    "<" if t.jsx == Jsx::Code && !self.operand_before(i) => {
                        // Generic arrow <T>(x: T) => x or an angle-bracket assertion <T>x.
                        if let Some(c) = self.type_args(i) {
                            if self.is(c + 1, "(") && self.is_arrow(c + 1) {
                                let s = self.new_scope(ScopeKind::Arrow, i, c, scope, NONE);
                                self.type_params(i, s);
                                i = self.arrow(c + 1, end, scope, stop);
                                self.scopes[s as usize].end =
                                    self.t.get(i.saturating_sub(1)).map(|t| t.end).unwrap_or(0);
                            } else {
                                self.type_ranges.push((i as u32, c as u32 + 1));
                                i = c + 1;
                            }
                            continue;
                        }
                    }
                    _ => {}
                }
            }
            i += 1;
        }
        i.min(end)
    }

    fn is_reserved_word(&self, i: usize) -> bool {
        is_reserved(self.tx(i)) && self.tx(i) != "this"
    }

    /// Comma-separated expressions inside brackets [i, end).
    fn expr_list(&mut self, mut i: usize, end: usize, scope: u32, fscope: u32) {
        while i < end {
            let j = self.expr(i, end, scope, fscope, Stop::All);
            i = if j <= i { i + 1 } else { j + 1 };
        }
    }

    /// ( at i starts an arrow function's parameter list.
    fn is_arrow(&self, i: usize) -> bool {
        self.arrow_token(i).is_some()
    }

    /// Index of the => after the parameter list at i.
    fn arrow_token(&self, i: usize) -> Option<usize> {
        let c = self.close(i);
        if c >= self.n {
            return None;
        }
        if self.is(c + 1, "=>") {
            return Some(c + 1);
        }
        if !self.is(c + 1, ":") {
            return None;
        }
        let mut j = c + 2;
        let mut depth = 0i32;
        let limit = (j + 400).min(self.n);
        while j < limit {
            match self.tx(j) {
                "(" | "[" | "{" if self.t[j].kind == Tok::Punct => {
                    j = self.close(j);
                }
                "<" => depth += 1,
                ">" => depth -= 1,
                "=>" if depth <= 0 => return Some(j),
                ";" | "," | ")" | "]" | "}" | "=" if self.t[j].kind == Tok::Punct && depth <= 0 => {
                    return None
                }
                _ => {}
            }
            j += 1;
        }
        None
    }

    /// Arrow function whose parameters start at i (a ( or a single name).
    fn arrow(&mut self, i: usize, end: usize, scope: u32, stop: Stop) -> usize {
        let s = self.new_scope(ScopeKind::Arrow, i, i, scope, NONE);
        let mut j;
        if self.is(i, "(") {
            let c = self.close(i);
            self.params(i, c, s, NONE);
            let Some(arrow) = self.arrow_token(i) else {
                return c + 1;
            };
            if arrow > c + 1 {
                self.type_ranges.push((c as u32 + 2, arrow as u32));
                self.mark_type_keys(c + 2, arrow);
            }
            j = arrow + 1;
        } else {
            let d = self.decl(i, Kind::Param, i, VALUE);
            self.add(d, s);
            j = i + 2;
        }
        if self.is(j, "{") {
            let c = self.close(j);
            self.stmts(j + 1, c, s, s);
            self.scopes[s as usize].end = self
                .t
                .get(c)
                .map(|t| t.end)
                .unwrap_or(self.src.len() as u32);
            return c + 1;
        }
        let stop = if stop == Stop::All {
            Stop::Single
        } else {
            stop
        };
        let body_start = j;
        j = self.expr(j, end, s, s, stop);
        if j > body_start {
            self.scopes[s as usize]
                .returns
                .push((body_start as u32, j as u32));
        }
        self.scopes[s as usize].end = self.t.get(j.saturating_sub(1)).map(|t| t.end).unwrap_or(0);
        j
    }

    /// Parameters inside ( at open .. ) at close, bound in scope. Parameter
    /// properties become members of ctor_class.
    fn params(&mut self, open: usize, close: usize, scope: u32, ctor_class: u32) {
        let mut k = open + 1;
        while k < close {
            let pstart = k;
            k = self.decorators(k, close);
            let mut prop = false;
            while matches!(
                self.tx(k),
                "public" | "private" | "protected" | "readonly" | "override"
            ) && (self.name(k + 1)
                || self.is(k + 1, "{")
                || self.is(k + 1, "[")
                || self.ident(k + 1) && self.tx(k + 1) != "this")
            {
                prop = true;
                k += 1;
            }
            let mut j;
            let mut decls = Vec::new();
            let mut pattern_decls = Vec::new();
            if self.is(k, "this") {
                j = k + 1;
            } else {
                if self.is(k, "...") {
                    k += 1;
                }
                let single = self.ident(k);
                let (after, ds) = self.pattern(k, close, scope, Kind::Param, pstart);
                j = after;
                if single {
                    decls = ds;
                } else {
                    pattern_decls = ds;
                }
            }
            if self.is(j, "?") {
                j += 1;
            }
            if self.is(j, ":") {
                let te = self.type_(j + 1, close, false);
                for &d in &decls {
                    self.decls[d as usize].ty = Some((j as u32 + 1, te as u32));
                    self.decls[d as usize].head_end = te as u32;
                }
                for &d in &pattern_decls {
                    self.decls[d as usize].pattern_ty = Some((j as u32 + 1, te as u32));
                    self.decls[d as usize].head_end = te as u32;
                }
                j = te;
            }
            if self.is(j, "=") {
                let e = self.expr(j + 1, close, scope, scope, Stop::Single);
                for &d in &decls {
                    self.decls[d as usize].init = Some((j as u32 + 1, e as u32));
                }
                j = e;
            }
            if prop && ctor_class != NONE {
                if let Some(&d) = decls.first() {
                    let mut m = self.decls[d as usize].clone();
                    m.kind = Kind::Property;
                    m.scope = NONE;
                    m.stmt_tok = pstart as u32;
                    self.add_member(ctor_class, m);
                }
            }
            while j < close && !self.is(j, ",") {
                if matches!(self.tx(j), "(" | "[" | "{") && self.t[j].kind == Tok::Punct {
                    j = self.close(j);
                }
                j += 1;
            }
            k = j + 1;
        }
    }

    /// A binding pattern at i: a name, { ... } or [ ... ]. Returns the
    /// index after it and the declarations it bound.
    fn pattern(
        &mut self,
        i: usize,
        end: usize,
        bind: u32,
        kind: Kind,
        stmt_tok: usize,
    ) -> (usize, Vec<u32>) {
        let mut out = Vec::new();
        if self.ident(i) && !matches!(self.tx(i), "this" | "true" | "false" | "null") {
            let d = self.decl(i, kind, stmt_tok, VALUE);
            out.push(self.add(d, bind));
            return (i + 1, out);
        }
        let object = self.is(i, "{");
        if !object && !self.is(i, "[") {
            return (i, out);
        }
        let c = self.close(i).min(end);
        let mut k = i + 1;
        while k < c {
            if self.is(k, ",") {
                k += 1;
                continue;
            }
            if self.is(k, "...") {
                let (a, ds) = self.pattern(k + 1, c, bind, kind, stmt_tok);
                out.extend(ds);
                k = a;
            } else if object && self.is(k, "[") {
                let cc = self.close(k);
                self.expr_list(k + 1, cc, bind, bind);
                k = cc + 1;
                if self.is(k, ":") {
                    let (a, ds) = self.pattern(k + 1, c, bind, kind, stmt_tok);
                    out.extend(ds);
                    k = a;
                }
            } else if object
                && matches!(self.t[k].kind, Tok::Ident | Tok::Str | Tok::Num)
                && self.is(k + 1, ":")
            {
                self.keys[k] = true;
                let (a, ds) = self.pattern(k + 2, c, bind, kind, stmt_tok);
                out.extend(ds);
                k = a;
            } else {
                let (a, ds) = self.pattern(k, c, bind, kind, stmt_tok);
                out.extend(ds);
                k = if a == k { k + 1 } else { a };
            }
            if self.is(k, "=") {
                k = self.expr(k + 1, c, bind, bind, Stop::Single);
            }
            while k < c && !self.is(k, ",") {
                if matches!(self.tx(k), "(" | "[" | "{") && self.t[k].kind == Tok::Punct {
                    k = self.close(k);
                }
                k += 1;
            }
        }
        (c + 1, out)
    }

    /// Index of the > closing the < at i, skipping nested brackets.
    fn angle_close(&self, i: usize) -> usize {
        let mut depth = 0i32;
        let mut j = i;
        while j < self.n {
            match self.tx(j) {
                "<" => depth += 1,
                ">" => {
                    depth -= 1;
                    if depth == 0 {
                        return j;
                    }
                }
                "(" | "[" | "{" if self.t[j].kind == Tok::Punct => j = self.close(j),
                ";" | ")" | "]" | "}" if self.t[j].kind == Tok::Punct => return j,
                _ => {}
            }
            j += 1;
        }
        self.n
    }

    /// Explicit type arguments at < (f<T>(x), new Map<K, V>()): the index of
    /// the closing >, when what follows reads as a call.
    fn type_args(&self, i: usize) -> Option<usize> {
        let mut depth = 0i32;
        let mut j = i;
        let limit = (i + 200).min(self.n);
        while j < limit {
            let t = self.t[j];
            let w = self.tx(j);
            match t.kind {
                Tok::Punct => match w {
                    "<" => depth += 1,
                    ">" => {
                        depth -= 1;
                        if depth == 0 {
                            let next = self.tx(j + 1);
                            let call = next == "("
                                || self.t.get(j + 1).is_some_and(|t| t.kind == Tok::Template);
                            return call.then_some(j);
                        }
                    }
                    "(" | "[" | "{" => j = self.close(j),
                    "." | "," | "|" | "&" | "?" | ":" | "=>" | "-" | "]" | "..." => {}
                    _ => return None,
                },
                Tok::Ident | Tok::Str | Tok::Num | Tok::Template => {}
                _ => return None,
            }
            j += 1;
        }
        None
    }

    /// Type parameters <...> at open, bound in scope.
    fn type_params(&mut self, open: usize, scope: u32) {
        let close = self.angle_close(open).min(self.n);
        let mut k = open + 1;
        while k < close {
            while matches!(self.tx(k), "const" | "in" | "out") && self.name(k + 1) {
                k += 1;
            }
            if self.name(k) {
                let d = self.decl(k, Kind::TypeParam, k, TYPE);
                self.add(d, scope);
                k += 1;
            }
            while k < close && !self.is(k, ",") {
                if self.is(k, "extends") || self.is(k, "=") {
                    k = self.type_(k + 1, close, false);
                    continue;
                }
                k += 1;
            }
            k += 1;
        }
    }

    /// A type starting at i; records its range and returns the stop index.
    /// before_body: a { after the first token starts a function body.
    fn type_(&mut self, i: usize, end: usize, before_body: bool) -> usize {
        let mut j = i;
        let mut depth = 0i32;
        while j < end {
            let t = self.t[j];
            let w = self.tx(j);
            if t.kind == Tok::Punct {
                match w {
                    "(" | "[" => {
                        let c = self.close(j);
                        self.mark_type_keys(j + 1, c);
                        j = c + 1;
                        continue;
                    }
                    "{" => {
                        if before_body && depth == 0 && j > i {
                            break;
                        }
                        let c = self.close(j);
                        self.mark_type_keys(j + 1, c);
                        j = c + 1;
                        continue;
                    }
                    "<" => depth += 1,
                    ">" => {
                        if depth == 0 {
                            break;
                        }
                        depth -= 1;
                    }
                    ")" | "]" | "}" | ";" => break,
                    "," | "=" if depth == 0 => break,
                    _ => {}
                }
            } else if j > i && depth == 0 && t.nl_before && self.type_ended(j - 1) {
                break;
            }
            j += 1;
        }
        let j = j.min(end);
        if j > i {
            self.type_ranges.push((i as u32, j as u32));
        }
        j
    }

    fn type_ended(&self, i: usize) -> bool {
        match self.t[i].kind {
            Tok::Ident => !matches!(
                self.tx(i),
                "keyof"
                    | "typeof"
                    | "extends"
                    | "is"
                    | "infer"
                    | "readonly"
                    | "unique"
                    | "new"
                    | "asserts"
            ),
            Tok::Punct => matches!(self.tx(i), ")" | "]" | "}" | ">"),
            _ => true,
        }
    }

    /// Inside a type: member and parameter names (a: T, a?: T, m(): T)
    /// are keys, not references.
    fn mark_type_keys(&mut self, a: usize, b: usize) {
        let b = b.min(self.n);
        for k in a..b {
            if !matches!(self.t[k].kind, Tok::Ident | Tok::Str | Tok::Num) {
                continue;
            }
            let prev = if k == 0 { "" } else { self.tx(k - 1) };
            let starts = matches!(prev, "{" | ";" | "," | "(" | "..." | "readonly" | "|")
                || self.t[k].nl_before;
            let colon = self.is(k + 1, ":")
                || self.is(k + 1, "?") && (self.is(k + 2, ":") || self.is(k + 2, "("));
            let method = self.is(k + 1, "(") && matches!(prev, "{" | ";" | ",")
                || self.t[k].nl_before && self.is(k + 1, "(");
            if starts && (colon || method) || self.is(k + 1, "in") && prev == "[" {
                self.keys[k] = true;
            }
        }
    }

    /// function [*] [name] <T>(params): R { body } at the function keyword.
    fn function(&mut self, i: usize, end: usize, scope: u32, is_expr: bool, st: usize) -> usize {
        let mut j = i + 1;
        if self.is(j, "*") {
            j += 1;
        }
        let named =
            self.name(j) || self.ident(j) && !self.is(j, "(") && !self.is(j, "<") && self.ident(j);
        let name_tok = if named { j } else { i };
        let mut d = self.decl(name_tok, Kind::Function, st, VALUE);
        d.start_tok = i as u32;
        let id = self.add(d, if !is_expr && named { scope } else { NONE });
        if named {
            j += 1;
        }
        self.function_rest(j, end, scope, id, NONE, is_expr && named)
    }

    /// Type parameters, parameters, return type and body from j; opens the
    /// function scope owned by decl id. Returns the index after the body.
    fn function_rest(
        &mut self,
        mut j: usize,
        end: usize,
        scope: u32,
        id: u32,
        ctor_class: u32,
        bind_self: bool,
    ) -> usize {
        let fs = self.new_scope(ScopeKind::Function, j, j, scope, id);
        if bind_self && id != NONE {
            self.scopes[fs as usize].bindings.push(id);
        }
        if self.is(j, "<") {
            let c = self.angle_close(j);
            self.type_params(j, fs);
            j = c + 1;
        }
        if self.is(j, "(") {
            let c = self.close(j);
            self.params(j, c, fs, ctor_class);
            j = c + 1;
        }
        if self.is(j, ":") {
            let te = self.type_(j + 1, end, true);
            if id != NONE {
                self.decls[id as usize].ty = Some((j as u32 + 1, te as u32));
            }
            j = te;
        }
        if id != NONE {
            self.decls[id as usize].head_end = j as u32;
            self.decls[id as usize].body_scope = fs;
        }
        if self.is(j, "{") && self.t[j].jsx == Jsx::Code {
            let c = self.close(j);
            self.stmts(j + 1, c, fs, fs);
            self.scopes[fs as usize].end = self
                .t
                .get(c)
                .map(|t| t.end)
                .unwrap_or(self.src.len() as u32);
            return c + 1;
        }
        self.scopes[fs as usize].end = self.t.get(j.saturating_sub(1)).map(|t| t.end).unwrap_or(0);
        j
    }

    /// Index of the { that opens a class/interface body after i.
    fn body_open(&self, mut j: usize, end: usize) -> usize {
        while j < end {
            match self.tx(j) {
                "{" if self.t[j].kind == Tok::Punct => return j,
                "<" => j = self.angle_close(j),
                "(" | "[" if self.t[j].kind == Tok::Punct => j = self.close(j),
                ";" | "}" if self.t[j].kind == Tok::Punct => return self.n,
                _ => {}
            }
            j += 1;
        }
        self.n
    }

    fn class(
        &mut self,
        i: usize,
        end: usize,
        scope: u32,
        fscope: u32,
        is_expr: bool,
        st: usize,
    ) -> usize {
        let mut j = i + 1;
        let named = self.name(j) && !matches!(self.tx(j), "extends" | "implements");
        let mut d = self.decl(if named { j } else { i }, Kind::Class, st, VALUE | TYPE);
        d.start_tok = i as u32;
        let id = self.add(d, if !is_expr && named { scope } else { NONE });
        if named {
            j += 1;
        }
        let body = self.body_open(j, end);
        let cs = self.new_scope(ScopeKind::Class, i, self.close(body), scope, id);
        self.decls[id as usize].body_scope = cs;
        if is_expr && named {
            self.scopes[cs as usize].bindings.push(id);
        }
        if self.is(j, "<") {
            let c = self.angle_close(j);
            self.type_params(j, cs);
            j = c + 1;
        }
        while j < body {
            let implements = self.is(j, "implements");
            if implements || self.is(j, "extends") {
                let s = j + 1;
                let mut e = s;
                while e < body && !self.is(e, "implements") {
                    if self.is(e, "<") {
                        let c = self.angle_close(e);
                        self.type_ranges.push((e as u32, c as u32 + 1));
                        e = c;
                    } else if self.is(e, "(") {
                        e = self.close(e);
                    }
                    e += 1;
                }
                let e = e.min(body);
                if implements {
                    self.type_ranges.push((s as u32, e as u32));
                } else {
                    self.expr(s, e, scope, fscope, Stop::All);
                }
                self.decls[id as usize]
                    .heritage
                    .push((implements, s as u32, e as u32));
                j = e;
            } else {
                j += 1;
            }
        }
        self.decls[id as usize].head_end = body as u32;
        if body >= self.n {
            return body;
        }
        self.class_body(body, cs, id);
        self.close(body) + 1
    }

    fn class_body(&mut self, open: usize, cs: u32, cls: u32) {
        let c = self.close(open);
        let mut k = open + 1;
        while k < c {
            if self.is(k, ";") || self.is(k, ",") {
                k += 1;
                continue;
            }
            let mst = k;
            k = self.decorators(k, c);
            let mut is_static = false;
            while MODIFIERS.contains(&self.tx(k))
                && !matches!(
                    self.tx(k + 1),
                    "(" | "=" | ";" | ":" | "?" | "!" | "<" | "}"
                )
                && !self
                    .t
                    .get(k + 1)
                    .is_some_and(|t| t.nl_before && self.tx(k) != "static")
            {
                is_static |= self.tx(k) == "static";
                k += 1;
            }
            if is_static && self.is(k, "{") {
                let cc = self.close(k);
                let s = self.new_scope(ScopeKind::Function, k, cc, cs, NONE);
                self.stmts(k + 1, cc, s, s);
                k = cc + 1;
                continue;
            }
            let mut kind = Kind::Method;
            if matches!(self.tx(k), "get" | "set")
                && !matches!(self.tx(k + 1), "(" | "=" | ";" | ":" | "?" | "<" | "}")
            {
                kind = if self.tx(k) == "get" {
                    Kind::Getter
                } else {
                    Kind::Setter
                };
                k += 1;
            }
            if self.is(k, "*") {
                k += 1;
            }
            let start = k;
            let name_tok = if self.is(k, "[") {
                let cc = self.close(k);
                if self.name(k + 1) && self.is(k + 2, ":") {
                    // Index signature.
                    self.mark_type_keys(k + 1, cc);
                    k = self.type_(cc + 1 + usize::from(self.is(cc + 1, ":")), c, false);
                    continue;
                }
                self.expr_list(k + 1, cc, cs, cs);
                k = cc + 1;
                None
            } else {
                k += 1;
                Some(start)
            };
            if self.is(k, "?") || self.is(k, "!") {
                k += 1;
            }
            let Some(name_tok) = name_tok else {
                k += 1;
                continue;
            };
            if self.is(k, "(") || self.is(k, "<") {
                if self.tx(name_tok) == "constructor" {
                    kind = Kind::Constructor;
                }
                let mut m = self.decl(name_tok, kind, mst, VALUE);
                m.start_tok = start as u32;
                m.is_static = is_static;
                let id = self.add_member(cls, m);
                let ctor = if kind == Kind::Constructor { cls } else { NONE };
                k = self.function_rest(k, c, cs, id, ctor, false);
            } else {
                let mut m = self.decl(name_tok, Kind::Property, mst, VALUE);
                m.start_tok = start as u32;
                m.is_static = is_static;
                if self.is(k, ":") {
                    let te = self.type_(k + 1, c, false);
                    m.ty = Some((k as u32 + 1, te as u32));
                    m.head_end = te as u32;
                    k = te;
                }
                if self.is(k, "=") {
                    let e = self.expr(k + 1, c, cs, cs, Stop::Member);
                    m.init = Some((k as u32 + 1, e as u32));
                    k = e;
                }
                self.add_member(cls, m);
            }
        }
    }

    fn interface(&mut self, i: usize, end: usize, scope: u32, st: usize) -> usize {
        let mut d = self.decl(i + 1, Kind::Interface, st, TYPE);
        d.start_tok = i as u32;
        let id = self.add(d, scope);
        let mut j = i + 2;
        let body = self.body_open(j, end);
        let is = self.new_scope(ScopeKind::Class, i, self.close(body), scope, id);
        self.decls[id as usize].body_scope = is;
        if self.is(j, "<") {
            let c = self.angle_close(j);
            self.type_params(j, is);
            j = c + 1;
        }
        if self.is(j, "extends") && body > j + 1 {
            self.type_ranges.push((j as u32 + 1, body as u32));
            self.decls[id as usize]
                .heritage
                .push((false, j as u32 + 1, body as u32));
        }
        self.decls[id as usize].head_end = body as u32;
        if body >= self.n {
            return body;
        }
        self.type_members(body, id, is);
        self.close(body) + 1
    }

    /// Members of an object type { ... } at open, recorded on owner.
    fn type_members(&mut self, open: usize, owner: u32, scope: u32) {
        let c = self.close(open);
        self.type_ranges.push((open as u32, c as u32 + 1));
        let mut k = open + 1;
        while k < c {
            if self.is(k, ";") || self.is(k, ",") {
                k += 1;
                continue;
            }
            let mst = k;
            while matches!(self.tx(k), "readonly" | "-" | "+")
                && !matches!(self.tx(k + 1), ":" | "?" | "(" | ";" | "}" | ",")
            {
                k += 1;
            }
            if self.is(k, "[")
                || self.is(k, "(")
                || self.is(k, "<")
                || self.is(k, "new") && (self.is(k + 1, "(") || self.is(k + 1, "<"))
            {
                let cc = if self.is(k, "<") {
                    self.angle_close(k)
                } else {
                    self.close(k)
                };
                self.mark_type_keys(k + 1, cc);
                k = cc + 1;
                if self.is(k, "?") {
                    k += 1;
                }
                if self.is(k, "(") {
                    let cc = self.close(k);
                    self.mark_type_keys(k + 1, cc);
                    k = cc + 1;
                }
                if self.is(k, ":") {
                    k = self.type_(k + 1, c, false);
                }
                k = k.max(mst + 1);
                continue;
            }
            let mut kind = Kind::Property;
            if matches!(self.tx(k), "get" | "set")
                && !matches!(self.tx(k + 1), "(" | ":" | "?" | ";" | "}" | ",")
            {
                kind = if self.tx(k) == "get" {
                    Kind::Getter
                } else {
                    Kind::Setter
                };
                k += 1;
            }
            if !matches!(
                self.t[k].kind,
                Tok::Ident | Tok::Str | Tok::Num | Tok::PrivateName
            ) {
                k += 1;
                continue;
            }
            let name_tok = k;
            self.keys[k] = true;
            k += 1;
            if self.is(k, "?") {
                k += 1;
            }
            let mut m = self.decl(name_tok, kind, mst, VALUE);
            if self.t[name_tok].kind == Tok::Str {
                m.name = self.str_value(name_tok);
            }
            m.start_tok = name_tok as u32;
            if self.is(k, "(") || self.is(k, "<") {
                if kind == Kind::Property {
                    m.kind = Kind::Method;
                }
                let id = self.add_member(owner, m);
                k = self.function_rest(k, c, scope, id, NONE, false);
            } else {
                if self.is(k, ":") {
                    let te = self.type_(k + 1, c, false);
                    m.ty = Some((k as u32 + 1, te as u32));
                    m.head_end = te as u32;
                    k = te;
                }
                self.add_member(owner, m);
            }
        }
    }

    fn type_alias(&mut self, i: usize, end: usize, scope: u32, st: usize) -> usize {
        let mut d = self.decl(i + 1, Kind::TypeAlias, st, TYPE);
        d.start_tok = i as u32;
        let id = self.add(d, scope);
        let mut j = i + 2;
        let ts = self.new_scope(ScopeKind::Class, i, i, scope, id);
        self.decls[id as usize].body_scope = ts;
        if self.is(j, "<") {
            let c = self.angle_close(j);
            self.type_params(j, ts);
            j = c + 1;
        }
        self.decls[id as usize].head_end = j as u32;
        if !self.is(j, "=") {
            return j;
        }
        j += 1;
        while self.is(j, "|") || self.is(j, "&") {
            j += 1;
        }
        if self.is(j, "{") {
            self.type_members(j, id, ts);
        }
        let e = self.type_(j, end, false);
        self.decls[id as usize].init = Some((j as u32, e as u32));
        self.scopes[ts as usize].end = self.t.get(e.saturating_sub(1)).map(|t| t.end).unwrap_or(0);
        e
    }

    fn enum_decl(&mut self, i: usize, end: usize, scope: u32, st: usize) -> usize {
        let mut d = self.decl(i + 1, Kind::Enum, st, VALUE | TYPE);
        d.start_tok = i as u32;
        let id = self.add(d, scope);
        let open = i + 2;
        if !self.is(open, "{") {
            return open;
        }
        let c = self.close(open).min(end);
        let mut k = open + 1;
        while k < c {
            if matches!(self.t[k].kind, Tok::Ident | Tok::Str) {
                let mut m = self.decl(k, Kind::EnumMember, k, VALUE);
                if self.t[k].kind == Tok::Str {
                    m.name = self.str_value(k);
                }
                self.keys[k] = true;
                let mut j = k + 1;
                if self.is(j, "=") {
                    let e = self.expr(j + 1, c, scope, scope, Stop::Single);
                    m.init = Some((j as u32 + 1, e as u32));
                    m.head_end = e as u32;
                    j = e;
                }
                self.add_member(id, m);
                k = j;
            }
            while k < c && !self.is(k, ",") {
                k += 1;
            }
            k += 1;
        }
        self.close(open) + 1
    }

    /// namespace A.B { }, module A { }, declare module "m" { }.
    fn namespace(&mut self, i: usize, end: usize, scope: u32, st: usize) -> usize {
        let ambient = self.t[i + 1].kind == Tok::Str;
        let mut j = i + 1;
        let mut d = self.decl(
            j,
            if ambient {
                Kind::AmbientModule
            } else {
                Kind::Namespace
            },
            st,
            VALUE | NAMESPACE,
        );
        d.start_tok = i as u32;
        if ambient {
            d.name = self.str_value(j);
        }
        let mut id = self.add(d, if ambient { NONE } else { scope });
        let mut outer = scope;
        j += 1;
        let body = self.body_open(j, end);
        let close = self.close(body);
        let mut s = self.new_scope(ScopeKind::Namespace, i, close, outer, id);
        self.decls[id as usize].body_scope = s;
        while self.is(j, ".") && self.name(j + 1) {
            let mut inner = self.decl(j + 1, Kind::Namespace, st, VALUE | NAMESPACE);
            inner.exported = true;
            inner.start_tok = i as u32;
            let inner_id = self.add_member(id, inner);
            outer = s;
            s = self.new_scope(ScopeKind::Namespace, j + 1, close, outer, inner_id);
            self.scopes[outer as usize].bindings.push(inner_id);
            self.decls[inner_id as usize].scope = outer;
            self.decls[inner_id as usize].body_scope = s;
            id = inner_id;
            j += 2;
        }
        self.decls[id as usize].head_end = j as u32;
        if body >= self.n || body != j {
            return j;
        }
        self.stmts(body + 1, close, s, s);
        // Members of ambient namespaces are exported with or without the
        // export modifier; a declare module "m" with export statements
        // exports only those.
        let declared = self.dts || (st..i).any(|k| self.is(k, "declare"));
        let implicit = declared && !(ambient && self.has_export_in(body, close));
        let bound = self.scopes[s as usize].bindings.clone();
        for b in bound {
            if implicit {
                self.decls[b as usize].exported = true;
            }
            if self.decls[b as usize].exported && !self.decls[id as usize].members.contains(&b) {
                self.decls[id as usize].members.push(b);
            }
        }
        close + 1
    }

    fn has_export_in(&self, open: usize, close: usize) -> bool {
        (open..close.min(self.n)).any(|k| self.is(k, "export"))
    }

    fn var_decl(&mut self, i: usize, end: usize, scope: u32, fscope: u32, st: usize) -> usize {
        let kind = match self.tx(i) {
            "const" | "using" => Kind::Const,
            "let" => Kind::Let,
            _ => Kind::Var,
        };
        let bind = if kind == Kind::Var {
            self.hoist(scope)
        } else {
            scope
        };
        let _ = fscope;
        let mut j = i + 1;
        loop {
            let single = self.ident(j);
            let object_pattern = self.is(j, "{");
            let (after, ds) = self.pattern(j, end, bind, kind, st);
            if after == j {
                return j + 1;
            }
            for &d in &ds {
                self.decls[d as usize].start_tok = i as u32;
                self.decls[d as usize].head_end = after as u32;
            }
            let mut k = after;
            if self.is(k, "!") {
                k += 1;
            }
            if self.is(k, ":") {
                let te = self.type_(k + 1, end, false);
                if single {
                    self.decls[ds[0] as usize].ty = Some((k as u32 + 1, te as u32));
                    self.decls[ds[0] as usize].head_end = te as u32;
                } else {
                    for &d in &ds {
                        self.decls[d as usize].pattern_ty = Some((k as u32 + 1, te as u32));
                        self.decls[d as usize].head_end = te as u32;
                    }
                }
                k = te;
            }
            if self.is(k, "=") {
                let v = k + 1;
                if self.is(v, "require")
                    && self.is(v + 1, "(")
                    && self.t.get(v + 2).is_some_and(|t| t.kind == Tok::Str)
                    && self.is(v + 3, ")")
                {
                    let spec = self.str_value(v + 2);
                    self.specs.push(v as u32 + 2);
                    for &d in &ds {
                        let what = if single {
                            Imported::Require
                        } else if object_pattern {
                            Imported::Named(self.decls[d as usize].name.clone())
                        } else {
                            Imported::Require
                        };
                        let dd = &mut self.decls[d as usize];
                        dd.kind = Kind::Import;
                        dd.ns = VALUE | TYPE | NAMESPACE;
                        dd.import = Some(ImportInfo {
                            spec: spec.clone(),
                            spec_tok: v as u32 + 2,
                            what,
                            type_only: false,
                        });
                    }
                    k = v + 4;
                } else if single && self.is(v, "{") {
                    let c = self.object(v, scope, scope, ds[0]);
                    let e = self.expr(c + 1, end, scope, scope, Stop::Single);
                    self.decls[ds[0] as usize].init = Some((v as u32, e as u32));
                    k = e;
                } else {
                    let e = self.expr(v, end, scope, scope, Stop::Single);
                    if single {
                        self.decls[ds[0] as usize].init = Some((v as u32, e as u32));
                    } else {
                        for &d in &ds {
                            self.decls[d as usize].destructure_init = Some((v as u32, e as u32));
                        }
                    }
                    k = e;
                }
            }
            if self.is(k, ",") {
                j = k + 1;
                continue;
            }
            return if self.is(k, ";") { k + 1 } else { k.max(i + 1) };
        }
    }

    /// Object literal at open; members are recorded on owner when given.
    /// Returns the index of the closing brace.
    fn object(&mut self, open: usize, scope: u32, fscope: u32, owner: u32) -> usize {
        let c = self.close(open);
        let mut k = open + 1;
        while k < c {
            let mst = k;
            if self.is(k, "...") {
                k = self.expr(k + 1, c, scope, fscope, Stop::Single);
            } else {
                let mut j = k;
                let mut kind = Kind::Method;
                while matches!(self.tx(j), "async" | "get" | "set" | "*")
                    && !matches!(self.tx(j + 1), "(" | "," | ":" | "}" | "=" | "<")
                {
                    match self.tx(j) {
                        "get" => kind = Kind::Getter,
                        "set" => kind = Kind::Setter,
                        _ => {}
                    }
                    j += 1;
                }
                let mut name = None;
                if self.is(j, "[") {
                    let cc = self.close(j);
                    self.expr_list(j + 1, cc, scope, fscope);
                    j = cc + 1;
                } else if matches!(
                    self.t.get(j).map(|t| t.kind),
                    Some(Tok::Ident | Tok::Str | Tok::Num)
                ) {
                    name = Some(j);
                    j += 1;
                }
                if self.is(j, "?") {
                    j += 1;
                }
                if self.is(j, "(") || self.is(j, "<") {
                    let mut id = NONE;
                    if let Some(nt) = name {
                        self.keys[nt] = true;
                        if owner != NONE {
                            let mut m = self.decl(nt, kind, mst, VALUE);
                            m.start_tok = nt as u32;
                            id = self.add_member(owner, m);
                        }
                    }
                    j = self.function_rest(j, c, scope, id, NONE, false);
                } else if self.is(j, ":") {
                    let v = j + 1;
                    let mut id = NONE;
                    if let Some(nt) = name {
                        self.keys[nt] = true;
                        if owner != NONE {
                            let mut m = self.decl(nt, Kind::Property, mst, VALUE);
                            if self.t[nt].kind == Tok::Str {
                                m.name = self.str_value(nt);
                            }
                            id = self.add_member(owner, m);
                        }
                    }
                    let e = if self.is(v, "{") && id != NONE {
                        let oc = self.object(v, scope, fscope, id);
                        self.expr(oc + 1, c, scope, fscope, Stop::Single)
                    } else {
                        self.expr(v, c, scope, fscope, Stop::Single)
                    };
                    if id != NONE {
                        self.decls[id as usize].init = Some((v as u32, e as u32));
                        self.decls[id as usize].head_end = v as u32 - 1;
                    }
                    j = e;
                } else if let Some(nt) = name {
                    if owner != NONE && self.t[nt].kind == Tok::Ident {
                        let mut m = self.decl(nt, Kind::Property, mst, VALUE);
                        m.init = Some((nt as u32, nt as u32 + 1));
                        self.add_member(owner, m);
                    }
                    if self.is(j, "=") {
                        j = self.expr(j + 1, c, scope, fscope, Stop::Single);
                    }
                }
                k = j;
            }
            while k < c && !self.is(k, ",") {
                if matches!(self.tx(k), "(" | "[" | "{") && self.t[k].kind == Tok::Punct {
                    k = self.close(k);
                }
                k += 1;
            }
            k += 1;
        }
        c
    }

    fn str_tok(&self, i: usize) -> bool {
        i < self.n && self.t[i].kind == Tok::Str
    }

    fn import(&mut self, i: usize, end: usize, scope: u32, st: usize) -> usize {
        let mut j = i + 1;
        let mut type_only = false;
        if self.is(j, "type")
            && (self.name(j + 1) && !self.is(j + 1, "from")
                || self.is(j + 1, "{")
                || self.is(j + 1, "*"))
        {
            type_only = true;
            j += 1;
        }
        if self.str_tok(j) {
            self.specs.push(j as u32);
            return j + 1;
        }
        if self.name(j) && self.is(j + 1, "=") {
            let mut d = self.decl(j, Kind::Import, st, VALUE | TYPE | NAMESPACE);
            d.start_tok = i as u32;
            let v = j + 2;
            let info = if self.is(v, "require") && self.is(v + 1, "(") && self.str_tok(v + 2) {
                self.specs.push(v as u32 + 2);
                ImportInfo {
                    spec: self.str_value(v + 2),
                    spec_tok: v as u32 + 2,
                    what: Imported::Require,
                    type_only,
                }
            } else {
                let mut e = v;
                while e < end
                    && (self.ident(e) || self.is(e, "."))
                    && !(e > v && self.t[e].nl_before)
                {
                    e += 1;
                }
                ImportInfo {
                    spec: String::new(),
                    spec_tok: NONE,
                    what: Imported::Entity(v as u32, e as u32),
                    type_only,
                }
            };
            let next = if info.spec_tok != NONE {
                v + 4
            } else if let Imported::Entity(_, e) = info.what {
                e as usize
            } else {
                v
            };
            d.import = Some(info);
            d.head_end = next as u32;
            self.add(d, scope);
            return next;
        }
        let mut bindings: Vec<(usize, Imported, usize, bool)> = Vec::new();
        if self.name(j) && !self.is(j, "from")
            || self.name(j) && self.is(j + 1, "from") && self.str_tok(j + 2)
        {
            bindings.push((j, Imported::Default, j, type_only));
            j += 1;
            if self.is(j, ",") {
                j += 1;
            }
        }
        if self.is(j, "*") && self.is(j + 1, "as") && self.ident(j + 2) {
            bindings.push((j + 2, Imported::Namespace, j + 2, type_only));
            j += 3;
        } else if self.is(j, "{") {
            let c = self.close(j);
            let mut k = j + 1;
            while k < c {
                let mut ty = type_only;
                if self.is(k, "type")
                    && (self.ident(k + 1) || self.str_tok(k + 1))
                    && !(self.is(k + 1, "as") && !self.ident(k + 2))
                    && !self.is(k + 1, ",")
                {
                    ty = true;
                    k += 1;
                }
                if !(self.ident(k) || self.str_tok(k)) {
                    k += 1;
                    continue;
                }
                let orig = k;
                let orig_name = if self.str_tok(k) {
                    self.str_value(k)
                } else {
                    self.tx(k).to_string()
                };
                k += 1;
                let alias = if self.is(k, "as") && self.ident(k + 1) {
                    k += 2;
                    k - 1
                } else {
                    orig
                };
                let what = if orig_name == "default" {
                    Imported::Default
                } else {
                    Imported::Named(orig_name)
                };
                bindings.push((alias, what, orig, ty));
                while k < c && !self.is(k, ",") {
                    k += 1;
                }
                k += 1;
            }
            j = c + 1;
        }
        let mut spec = (String::new(), NONE);
        if self.is(j, "from") && self.str_tok(j + 1) {
            spec = (self.str_value(j + 1), j as u32 + 1);
            self.specs.push(j as u32 + 1);
            j += 2;
        }
        if (self.is(j, "with") || self.is(j, "assert"))
            && self.is(j + 1, "{")
            && !self.t[j].nl_before
        {
            j = self.close(j + 1) + 1;
        }
        for (alias, what, orig, ty) in bindings {
            let mut d = self.decl(alias, Kind::Import, st, VALUE | TYPE | NAMESPACE);
            d.start_tok = i as u32;
            d.head_end = j as u32;
            d.import = Some(ImportInfo {
                spec: spec.0.clone(),
                spec_tok: spec.1,
                what,
                type_only: ty,
            });
            let id = self.add(d, scope);
            if orig != alias {
                self.keys[orig] = true;
                self.tok_decl.insert(orig as u32, id);
            }
        }
        j
    }

    /// The expression at k is a lone name (export default x, export = x).
    fn lone_name(&self, k: usize, end: usize) -> bool {
        self.name(k)
            && (k + 1 >= end
                || self.is(k + 1, ";")
                || self.is(k + 1, "}")
                || self.t[k + 1].nl_before)
    }

    fn container_of(&self, scope: u32) -> u32 {
        let s = &self.scopes[scope as usize];
        if s.kind == ScopeKind::Namespace {
            s.owner
        } else {
            NONE
        }
    }

    fn export(&mut self, i: usize, end: usize, scope: u32, fscope: u32) -> usize {
        let container = self.container_of(scope);
        let mut j = i + 1;
        if self.is(j, "default") {
            let k = j + 1;
            let declaration = matches!(self.tx(k), "function" | "class" | "interface")
                || self.is(k, "async") && self.is(k + 1, "function")
                || self.is(k, "abstract") && self.is(k + 1, "class");
            if declaration {
                let before = self.decls.len();
                let next = self.stmt_inner(k, end, scope, fscope, i);
                if before < self.decls.len() {
                    let d = &mut self.decls[before];
                    if matches!(d.name.as_str(), "function" | "class") {
                        d.name = "default".to_string();
                        d.name_tok = j as u32;
                    }
                    d.default = true;
                    d.exported = true;
                    d.stmt_tok = i as u32;
                    self.exports.push(Export {
                        name: "default".into(),
                        name_tok: j as u32,
                        container,
                        what: ExportWhat::Decl(before as u32),
                    });
                }
                return next;
            }
            if self.lone_name(k, end) {
                let name = self.tx(k).to_string();
                self.exports.push(Export {
                    name: "default".into(),
                    name_tok: j as u32,
                    container,
                    what: ExportWhat::Local(name, k as u32),
                });
                return k + 1;
            }
            let mut d = self.decl(j, Kind::ExportDefault, i, VALUE);
            d.name = "default".into();
            d.exported = true;
            d.default = true;
            let id = self.add(d, NONE);
            let e = if self.is(k, "{") {
                self.object(k, scope, fscope, id) + 1
            } else {
                self.expr(k, end, scope, fscope, Stop::All)
            };
            self.decls[id as usize].init = Some((k as u32, e as u32));
            self.decls[id as usize].head_end = e as u32;
            self.exports.push(Export {
                name: "default".into(),
                name_tok: j as u32,
                container,
                what: ExportWhat::Decl(id),
            });
            return e;
        }
        if self.is(j, "=") {
            return self.export_equals(i, j + 1, end, scope, fscope, container);
        }
        if self.is(j, "as") && self.is(j + 1, "namespace") {
            if self.ident(j + 2) {
                self.umd.push(self.tx(j + 2).to_string());
            }
            return j + 3;
        }
        if self.is(j, "type") && (self.is(j + 1, "{") || self.is(j + 1, "*")) {
            j += 1;
        }
        if self.is(j, "*") {
            let mut k = j + 1;
            let alias = if self.is(k, "as") && (self.ident(k + 1) || self.str_tok(k + 1)) {
                k += 2;
                Some(k - 1)
            } else {
                None
            };
            if self.is(k, "from") && self.str_tok(k + 1) {
                let spec = self.str_value(k + 1);
                self.specs.push(k as u32 + 1);
                let what = match alias {
                    Some(_) => ExportWhat::ReExport {
                        spec,
                        spec_tok: k as u32 + 1,
                        name: "*".into(),
                        name_tok: j as u32,
                    },
                    None => ExportWhat::Star {
                        spec,
                        spec_tok: k as u32 + 1,
                    },
                };
                let name = alias
                    .map(|a| self.tx(a).trim_matches(['"', '\'']).to_string())
                    .unwrap_or_else(|| "*".into());
                let name_tok = alias.unwrap_or(j) as u32;
                let idx = self.exports.len() as u32;
                self.exports.push(Export {
                    name,
                    name_tok,
                    container,
                    what,
                });
                if let Some(a) = alias {
                    self.export_names.push((a as u32, idx));
                }
                return k + 2;
            }
            return k;
        }
        if self.is(j, "{") {
            return self.export_list(j, end, container);
        }
        self.stmt_inner(j, end, scope, fscope, i)
    }

    fn export_equals(
        &mut self,
        i: usize,
        k: usize,
        end: usize,
        scope: u32,
        fscope: u32,
        container: u32,
    ) -> usize {
        if self.lone_name(k, end) {
            let name = self.tx(k).to_string();
            self.exports.push(Export {
                name: "=".into(),
                name_tok: k as u32,
                container,
                what: ExportWhat::Local(name, k as u32),
            });
            return k + 1;
        }
        let mut d = self.decl(k.saturating_sub(1), Kind::ExportDefault, i, VALUE);
        d.name = "=".into();
        d.exported = true;
        let id = self.add(d, NONE);
        let e = if self.is(k, "{") {
            self.object(k, scope, fscope, id) + 1
        } else {
            self.expr(k, end, scope, fscope, Stop::All)
        };
        self.decls[id as usize].init = Some((k as u32, e as u32));
        self.decls[id as usize].head_end = e as u32;
        self.exports.push(Export {
            name: "=".into(),
            name_tok: k as u32,
            container,
            what: ExportWhat::Decl(id),
        });
        e
    }

    /// export { a, b as c } [from "m"] at the {.
    fn export_list(&mut self, open: usize, end: usize, container: u32) -> usize {
        let c = self.close(open);
        let mut items = Vec::new();
        let mut k = open + 1;
        while k < c {
            if self.is(k, "type")
                && (self.ident(k + 1) || self.str_tok(k + 1))
                && !self.is(k + 1, "as")
            {
                k += 1;
            }
            if !(self.ident(k) || self.str_tok(k)) {
                k += 1;
                continue;
            }
            let local = k;
            k += 1;
            let exported = if self.is(k, "as") && (self.ident(k + 1) || self.str_tok(k + 1)) {
                k += 2;
                k - 1
            } else {
                local
            };
            items.push((local, exported));
            while k < c && !self.is(k, ",") {
                k += 1;
            }
            k += 1;
        }
        let mut j = c + 1;
        let mut from = None;
        if self.is(j, "from") && self.str_tok(j + 1) && j + 1 < end.max(j + 2) {
            from = Some((self.str_value(j + 1), j as u32 + 1));
            self.specs.push(j as u32 + 1);
            j += 2;
        }
        if (self.is(j, "with") || self.is(j, "assert")) && self.is(j + 1, "{") {
            j = self.close(j + 1) + 1;
        }
        for (local, exported) in items {
            let local_name = if self.str_tok(local) {
                self.str_value(local)
            } else {
                self.tx(local).to_string()
            };
            let exported_name = if self.str_tok(exported) {
                self.str_value(exported)
            } else {
                self.tx(exported).to_string()
            };
            let what = match &from {
                Some((spec, spec_tok)) => ExportWhat::ReExport {
                    spec: spec.clone(),
                    spec_tok: *spec_tok,
                    name: local_name,
                    name_tok: local as u32,
                },
                None => ExportWhat::Local(local_name, local as u32),
            };
            let idx = self.exports.len() as u32;
            self.exports.push(Export {
                name: exported_name,
                name_tok: exported as u32,
                container,
                what,
            });
            self.export_names.push((local as u32, idx));
            if exported != local {
                self.export_names.push((exported as u32, idx));
            }
        }
        j
    }

    /// CommonJS exports in JavaScript: module.exports = ..., exports.x = ...,
    /// module.exports.x = .... Returns the index after the statement.
    fn cjs_assign(&mut self, i: usize, end: usize, scope: u32, fscope: u32) -> Option<usize> {
        if !self.js {
            return None;
        }
        let mut j = i;
        if self.is(j, "module") && self.is(j + 1, ".") && self.is(j + 2, "exports") {
            j += 3;
            if self.is(j, "=") && !self.is(j + 1, "=") {
                let container = NONE;
                let next = self.export_equals(i, j + 1, end, scope, fscope, container);
                return Some(next);
            }
        } else if self.is(j, "exports") {
            j += 1;
        } else {
            return None;
        }
        if !(self.is(j, ".") && self.ident(j + 1) && self.is(j + 2, "=")) {
            return None;
        }
        let name_tok = j + 1;
        let mut d = self.decl(name_tok, Kind::Property, i, VALUE);
        d.exported = true;
        let id = self.add(d, NONE);
        let v = j + 3;
        let e = if self.is(v, "{") {
            self.object(v, scope, fscope, id) + 1
        } else {
            self.expr(v, end, scope, fscope, Stop::All)
        };
        self.decls[id as usize].init = Some((v as u32, e as u32));
        self.decls[id as usize].head_end = v as u32 - 1;
        let name = self.tx(name_tok).to_string();
        self.exports.push(Export {
            name,
            name_tok: name_tok as u32,
            container: NONE,
            what: ExportWhat::Decl(id),
        });
        Some(if self.is(e, ";") { e + 1 } else { e.max(i + 1) })
    }
}
