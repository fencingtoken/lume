//! Lightweight declaration scan of one Java file: package, imports, types
//! (classes, interfaces, enums, records, annotation types, anonymous and
//! local classes) with their fields, methods, constructors, enum constants
//! and record components, plus parameters and local variables with the
//! token range where each is visible. No full parse: declarations are
//! recognized by shape (modifiers, type, name, then "(" / "=" / ";").

use super::lex::{self, is_keyword, Tok, Token, PRIMITIVES};
use std::collections::HashMap;

pub const NONE: u32 = u32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TypeKind {
    Class,
    Interface,
    Enum,
    Record,
    Annotation,
    Anonymous,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DKind {
    Field,
    Method,
    Ctor,
    EnumConst,
    RecordComp,
    Param,
    Local,
}

/// A written type: Outer.Inner<Args>[] (type arguments of the last
/// segment only). A wildcard "?" has no segments; "? extends X" is X.
#[derive(Clone, Debug, Default)]
pub struct TypeSyn {
    pub segs: Vec<(String, u32)>,
    pub args: Vec<TypeSyn>,
    pub dims: u32,
    pub start: u32,
    pub end: u32,
}

impl TypeSyn {
    pub fn last(&self) -> &str {
        self.segs.last().map(|s| s.0.as_str()).unwrap_or("")
    }
    pub fn is_primitive(&self) -> bool {
        self.segs.len() == 1 && PRIMITIVES.contains(&self.segs[0].0.as_str())
    }
}

#[derive(Clone, Debug)]
pub struct TypeParam {
    pub name: String,
    pub name_tok: u32,
    pub bound: Option<TypeSyn>,
}

#[derive(Clone, Debug)]
pub struct TypeDecl {
    pub name: String,
    pub kind: TypeKind,
    pub name_tok: u32,
    /// First token of the declaration (annotations and modifiers included).
    pub start_tok: u32,
    /// Body braces.
    pub open: u32,
    pub close: u32,
    pub outer: u32,
    /// Declared in a block (local class); visible until scope_end.
    pub local: bool,
    pub scope_end: u32,
    pub type_params: Vec<TypeParam>,
    pub extends: Vec<TypeSyn>,
    pub implements: Vec<TypeSyn>,
    pub members: Vec<u32>,
    pub nested: Vec<u32>,
}

#[derive(Clone, Debug)]
pub struct Decl {
    pub name: String,
    pub kind: DKind,
    pub name_tok: u32,
    pub start_tok: u32,
    /// Declaring type (members) or enclosing type (params, locals).
    pub owner: u32,
    /// Declared type; None for constructors, var and implicit lambda params.
    pub ty: Option<TypeSyn>,
    pub is_var: bool,
    pub init: Option<(u32, u32)>,
    pub params: Vec<u32>,
    pub varargs: bool,
    pub is_static: bool,
    pub type_params: Vec<TypeParam>,
    /// Token range where a param / local is visible (inclusive, exclusive).
    pub scope: (u32, u32),
    /// End (exclusive) of the signature tokens.
    pub head_end: u32,
    /// Method / constructor body braces, NONE when abstract.
    pub body: (u32, u32),
}

#[derive(Clone, Debug)]
pub struct Import {
    pub path: Vec<(String, u32)>,
    pub is_static: bool,
    pub wildcard: bool,
}

pub struct FileModel {
    pub text: String,
    pub line_starts: Vec<u32>,
    pub tokens: Vec<Token>,
    pub comments: Vec<(u32, u32)>,
    /// Matching bracket of every ( [ { and ) ] }, NONE otherwise.
    pub matching: Vec<u32>,
    /// Innermost open bracket around each token, NONE at top level.
    pub parent: Vec<u32>,
    pub package: String,
    pub package_toks: Vec<u32>,
    pub imports: Vec<Import>,
    pub types: Vec<TypeDecl>,
    pub decls: Vec<Decl>,
    pub top: Vec<u32>,
    /// Name token -> declaration / type.
    pub decl_at: HashMap<u32, u32>,
    pub type_at: HashMap<u32, u32>,
    /// Params and locals by name.
    pub locals: HashMap<String, Vec<u32>>,
}

impl FileModel {
    pub fn t(&self, i: usize) -> &str {
        match self.tokens.get(i) {
            Some(t) => &self.text[t.start as usize..t.end as usize],
            None => "",
        }
    }
    pub fn tu(&self, i: u32) -> &str {
        self.t(i as usize)
    }
    pub fn is_ident(&self, i: usize) -> bool {
        self.tokens.get(i).is_some_and(|t| t.kind == Tok::Ident) && !is_keyword(self.t(i))
    }
    pub fn m(&self, i: usize) -> usize {
        self.matching.get(i).copied().unwrap_or(NONE) as usize
    }
    pub fn mt(&self, i: usize) -> usize {
        self.m(i).min(self.tokens.len())
    }
    /// Skip one annotation (@a.b.Name(...)) starting at '@'.
    pub fn skip_annotation(&self, mut i: usize) -> usize {
        i += 1;
        while self.is_ident(i) {
            i += 1;
            if self.t(i) == "." && self.is_ident(i + 1) {
                i += 1;
            } else {
                break;
            }
        }
        if self.t(i) == "(" {
            i = self.mt(i) + 1;
        }
        i
    }

    pub fn skip_type_annotations(&self, mut i: usize) -> usize {
        while self.t(i) == "@" && self.t(i + 1) != "interface" {
            i = self.skip_annotation(i);
        }
        i
    }

    /// A type at i: (syntax, next token).
    pub fn parse_type(&self, i: usize) -> Option<(TypeSyn, usize)> {
        let mut j = self.skip_type_annotations(i);
        let start = j as u32;
        if self.t(j) == "?" {
            j += 1;
            if matches!(self.t(j), "extends" | "super") {
                // ? super X keeps X: a lambda for Consumer<? super X> takes an X.
                let (mut b, k) = self.parse_type(j + 1)?;
                b.start = start;
                b.end = k as u32;
                return Some((b, k));
            }
            return Some((
                TypeSyn {
                    start,
                    end: j as u32,
                    ..Default::default()
                },
                j,
            ));
        }
        let first = self.t(j);
        let prim = PRIMITIVES.contains(&first);
        if !prim && !self.is_ident(j) {
            return None;
        }
        let mut ty = TypeSyn {
            start,
            ..Default::default()
        };
        ty.segs.push((first.to_string(), j as u32));
        j += 1;
        if !prim {
            loop {
                if self.t(j) == "<" {
                    let (args, k) = self.type_args(j)?;
                    ty.args = args;
                    j = k;
                }
                let k = self.skip_type_annotations(j + 1);
                if self.t(j) == "." && self.is_ident(k) {
                    ty.segs.push((self.t(k).to_string(), k as u32));
                    ty.args.clear();
                    j = k + 1;
                } else {
                    break;
                }
            }
        }
        loop {
            let k = self.skip_type_annotations(j);
            if self.t(k) == "[" && self.t(k + 1) == "]" {
                ty.dims += 1;
                j = k + 2;
            } else {
                break;
            }
        }
        ty.end = j as u32;
        Some((ty, j))
    }

    /// <A, B<C>> or the diamond <>: (arguments, next token).
    pub fn type_args(&self, i: usize) -> Option<(Vec<TypeSyn>, usize)> {
        let mut j = i + 1;
        let mut out = Vec::new();
        if self.t(j) == ">" {
            return Some((out, j + 1));
        }
        loop {
            let (a, k) = self.parse_type(j)?;
            out.push(a);
            match self.t(k) {
                "," => j = k + 1,
                ">" => return Some((out, k + 1)),
                _ => return None,
            }
        }
    }

    /// The innermost type whose body contains token i.
    pub fn enclosing_type(&self, i: u32) -> u32 {
        let mut best = NONE;
        for (k, ty) in self.types.iter().enumerate() {
            if ty.open < i
                && i < ty.close
                && (best == NONE || ty.open > self.types[best as usize].open)
            {
                best = k as u32;
            }
        }
        best
    }
    /// Methods / constructors whose header or body contains token i.
    pub fn enclosing_method(&self, i: u32) -> u32 {
        let mut best = NONE;
        for (k, d) in self.decls.iter().enumerate() {
            if matches!(d.kind, DKind::Method | DKind::Ctor)
                && d.start_tok <= i
                && (i < d.head_end || d.body.0 != NONE && i < d.body.1)
                && (best == NONE || d.start_tok > self.decls[best as usize].start_tok)
            {
                best = k as u32;
            }
        }
        best
    }
}

fn line_starts(text: &str) -> Vec<u32> {
    let mut v = vec![0u32];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            v.push(i as u32 + 1);
        }
    }
    v
}

fn brackets(m: &mut FileModel) {
    let n = m.tokens.len();
    m.matching = vec![NONE; n];
    m.parent = vec![NONE; n];
    let mut stack: Vec<usize> = Vec::new();
    for i in 0..n {
        m.parent[i] = stack.last().map(|&s| s as u32).unwrap_or(NONE);
        if m.tokens[i].kind != Tok::Op {
            continue;
        }
        let s = m.t(i);
        match s {
            "(" | "[" | "{" => stack.push(i),
            ")" | "]" | "}" => {
                let want = match s {
                    ")" => "(",
                    "]" => "[",
                    _ => "{",
                };
                // Recover from a stray closer: pop to its opener if present.
                if let Some(pos) = stack.iter().rposition(|&o| m.t(o) == want) {
                    let o = stack[pos];
                    stack.truncate(pos);
                    m.matching[o] = i as u32;
                    m.matching[i] = o as u32;
                    m.parent[i] = stack.last().map(|&s| s as u32).unwrap_or(NONE);
                }
            }
            _ => {}
        }
    }
    // Unclosed openers match the end of the file.
    for o in stack {
        m.matching[o] = n as u32;
    }
}

const MODIFIERS: &[&str] = &[
    "public",
    "private",
    "protected",
    "static",
    "final",
    "abstract",
    "native",
    "synchronized",
    "transient",
    "volatile",
    "strictfp",
    "default",
];

struct Sc<'a> {
    m: &'a mut FileModel,
}

impl Sc<'_> {
    fn t(&self, i: usize) -> &str {
        self.m.t(i)
    }
    fn n(&self) -> usize {
        self.m.tokens.len()
    }
    fn ident(&self, i: usize) -> bool {
        self.m.is_ident(i)
    }
    fn mt(&self, i: usize) -> usize {
        self.m.m(i).min(self.n())
    }

    fn skip_annotation(&self, i: usize) -> usize {
        self.m.skip_annotation(i)
    }
    /// Annotations and modifiers; (next token, saw static).
    fn modifiers(&self, mut i: usize) -> (usize, bool) {
        let mut st = false;
        loop {
            let s = self.t(i);
            if s == "@" && self.t(i + 1) != "interface" {
                i = self.skip_annotation(i);
            } else if MODIFIERS.contains(&s) && !matches!(self.t(i + 1), ":" | "->") {
                st |= s == "static";
                i += 1;
            } else if s == "sealed" && self.ident(i + 1) {
                i += 1;
            } else if s == "non" && self.t(i + 1) == "-" && self.t(i + 2) == "sealed" {
                i += 3;
            } else {
                return (i, st);
            }
        }
    }

    fn skip_type_annotations(&self, i: usize) -> usize {
        self.m.skip_type_annotations(i)
    }
    fn parse_type(&self, i: usize) -> Option<(TypeSyn, usize)> {
        self.m.parse_type(i)
    }

    /// <T extends A & B, U>: (params, next token).
    fn type_params(&self, i: usize) -> (Vec<TypeParam>, usize) {
        let mut out = Vec::new();
        let mut j = i + 1;
        loop {
            j = self.skip_type_annotations(j);
            if !self.ident(j) {
                break;
            }
            let mut p = TypeParam {
                name: self.t(j).to_string(),
                name_tok: j as u32,
                bound: None,
            };
            j += 1;
            if self.t(j) == "extends" {
                if let Some((b, k)) = self.parse_type(j + 1) {
                    p.bound = Some(b);
                    j = k;
                    while self.t(j) == "&" {
                        match self.parse_type(j + 1) {
                            Some((_, k)) => j = k,
                            None => break,
                        }
                    }
                }
            }
            out.push(p);
            if self.t(j) == "," {
                j += 1;
            } else {
                break;
            }
        }
        // Resynchronize on the closing '>' whatever happened inside.
        let mut depth = 0i32;
        let mut k = i;
        while k < self.n() {
            match self.t(k) {
                "<" => depth += 1,
                ">" => {
                    depth -= 1;
                    if depth == 0 {
                        return (out, k + 1);
                    }
                }
                "{" | ";" | "(" => break,
                _ => {}
            }
            k += 1;
        }
        (out, j)
    }

    fn type_list(&self, mut j: usize) -> (Vec<TypeSyn>, usize) {
        let mut out = Vec::new();
        while let Some((ty, k)) = self.parse_type(j) {
            out.push(ty);
            if self.t(k) == "," {
                j = k + 1;
            } else {
                return (out, k);
            }
        }
        (out, j)
    }

    fn new_decl(&self, name_tok: usize, kind: DKind, start: usize, owner: u32) -> Decl {
        Decl {
            name: self.t(name_tok).to_string(),
            kind,
            name_tok: name_tok as u32,
            start_tok: start as u32,
            owner,
            ty: None,
            is_var: false,
            init: None,
            params: Vec::new(),
            varargs: false,
            is_static: false,
            type_params: Vec::new(),
            scope: (0, NONE),
            head_end: name_tok as u32 + 1,
            body: (NONE, NONE),
        }
    }

    fn add_decl(&mut self, d: Decl) -> u32 {
        let idx = self.m.decls.len() as u32;
        self.m.decl_at.insert(d.name_tok, idx);
        match d.kind {
            DKind::Param | DKind::Local => {
                self.m.locals.entry(d.name.clone()).or_default().push(idx)
            }
            _ => {
                if let Some(t) = self.m.types.get_mut(d.owner as usize) {
                    t.members.push(idx);
                }
            }
        }
        self.m.decls.push(d);
        idx
    }

    fn type_keyword(&self, j: usize) -> Option<TypeKind> {
        match self.t(j) {
            "class" if self.ident(j + 1) => Some(TypeKind::Class),
            "interface" if self.ident(j + 1) => Some(TypeKind::Interface),
            "enum" if self.ident(j + 1) => Some(TypeKind::Enum),
            "@" if self.t(j + 1) == "interface" && self.ident(j + 2) => Some(TypeKind::Annotation),
            "record" if self.ident(j + 1) && matches!(self.t(j + 2), "(" | "<") => {
                Some(TypeKind::Record)
            }
            _ => None,
        }
    }

    fn skip_to_semicolon(&self, mut j: usize, limit: usize) -> usize {
        while j < limit {
            match self.t(j) {
                "(" | "[" | "{" => j = self.mt(j) + 1,
                ";" => return j,
                "}" | ")" => return j,
                _ => j += 1,
            }
        }
        limit
    }

    /// End of an expression: the first ',' ';' or closer at depth 0.
    fn expr_end(&self, a: usize) -> usize {
        let n = self.n();
        let mut j = a;
        while j < n {
            match self.t(j) {
                "(" | "[" | "{" => j = self.mt(j) + 1,
                ")" | "]" | "}" | ";" | "," => return j,
                "new" => match self.parse_type(j + 1) {
                    Some((_, k)) => j = k.max(j + 1),
                    None => j += 1,
                },
                _ => j += 1,
            }
        }
        n
    }

    fn block_end(&self, i: usize) -> u32 {
        let mut p = self.m.parent.get(i).copied().unwrap_or(NONE);
        while p != NONE {
            if self.t(p as usize) == "{" {
                return self.m.matching[p as usize];
            }
            p = self.m.parent[p as usize];
        }
        self.n() as u32
    }

    /// End of the statement after a for / while header closing at pe.
    fn stmt_body_end(&self, pe: usize) -> u32 {
        if self.t(pe + 1) == "{" {
            return self.mt(pe + 1) as u32;
        }
        self.skip_to_semicolon(pe + 1, self.n()) as u32
    }

    fn lambda_end(&self, k: usize) -> u32 {
        if self.t(k) == "{" {
            self.mt(k) as u32
        } else {
            self.expr_end(k) as u32
        }
    }

    fn is_case_label(&self, i: usize) -> bool {
        let mut k = i;
        while k > 0 {
            k -= 1;
            let s = self.t(k);
            if s == "case" {
                return true;
            }
            if !(self.ident(k) || s == "," || s == ".") {
                return false;
            }
        }
        false
    }

    fn parse_type_decl(
        &mut self,
        start: usize,
        j: usize,
        kind: TypeKind,
        outer: u32,
        local: bool,
        scope_end: u32,
        _static: bool,
    ) -> usize {
        let name_i = if kind == TypeKind::Annotation {
            j + 2
        } else {
            j + 1
        };
        let mut k = name_i + 1;
        let mut tps = Vec::new();
        if self.t(k) == "<" {
            let (p, e) = self.type_params(k);
            tps = p;
            k = e;
        }
        let mut comps = None;
        if kind == TypeKind::Record && self.t(k) == "(" {
            comps = Some((k, self.mt(k)));
            k = self.mt(k) + 1;
        }
        let (mut ext, mut imp) = (Vec::new(), Vec::new());
        let n = self.n();
        while k < n && !matches!(self.t(k), "{" | ";" | "}") {
            match self.t(k) {
                "extends" => {
                    let (l, e) = self.type_list(k + 1);
                    ext = l;
                    k = e.max(k + 1);
                }
                "implements" => {
                    let (l, e) = self.type_list(k + 1);
                    imp = l;
                    k = e.max(k + 1);
                }
                _ => k += 1,
            }
        }
        if self.t(k) != "{" {
            return k + 1;
        }
        let td = TypeDecl {
            name: self.t(name_i).to_string(),
            kind,
            name_tok: name_i as u32,
            start_tok: start as u32,
            open: k as u32,
            close: self.mt(k) as u32,
            outer,
            local,
            scope_end,
            type_params: tps,
            extends: ext,
            implements: imp,
            members: Vec::new(),
            nested: Vec::new(),
        };
        let idx = self.m.types.len() as u32;
        self.m.types.push(td);
        self.m.type_at.insert(name_i as u32, idx);
        if outer != NONE && !local {
            self.m.types[outer as usize].nested.push(idx);
        } else if outer == NONE {
            self.m.top.push(idx);
        }
        if let Some((a, b)) = comps {
            self.params(a, b, idx, DKind::RecordComp, (0, NONE), false);
        }
        self.parse_body(idx);
        self.m.types[idx as usize].close as usize + 1
    }

    /// Parameters (or record components / lambda params) between the
    /// brackets a and b. lambda: a bare name is an untyped parameter.
    fn params(
        &mut self,
        a: usize,
        b: usize,
        owner: u32,
        kind: DKind,
        scope: (u32, u32),
        lambda: bool,
    ) -> (Vec<u32>, bool) {
        let mut out = Vec::new();
        let mut varargs = false;
        let mut j = a + 1;
        while j < b {
            let start = j;
            let (k, _) = self.modifiers(j);
            let mut next = k;
            if lambda && self.ident(k) && matches!(self.t(k + 1), "," | ")") {
                let mut d = self.new_decl(k, kind, start, owner);
                d.scope = scope;
                out.push(self.add_decl(d));
                next = k + 1;
            } else if let Some((mut ty, mut e)) = self.parse_type(k) {
                while self.t(e) == "|" {
                    match self.parse_type(e + 1) {
                        Some((_, x)) => e = x,
                        None => break,
                    }
                }
                e = self.skip_type_annotations(e);
                let va = self.t(e) == "...";
                if va {
                    e += 1;
                    ty.dims += 1;
                }
                if self.ident(e) {
                    let mut d = self.new_decl(e, kind, start, owner);
                    d.is_var = ty.segs.len() == 1 && ty.segs[0].0 == "var";
                    let mut x = e + 1;
                    while self.t(x) == "[" && self.t(x + 1) == "]" {
                        ty.dims += 1;
                        x += 2;
                    }
                    d.ty = (!d.is_var).then_some(ty);
                    d.scope = scope;
                    d.head_end = x as u32;
                    out.push(self.add_decl(d));
                    varargs |= va;
                    next = x;
                } else {
                    next = e;
                }
            }
            // To the next ',' at this depth.
            let mut x = next.max(start + 1);
            while x < b && self.t(x) != "," {
                x = match self.t(x) {
                    "(" | "[" | "{" => self.mt(x) + 1,
                    _ => x + 1,
                };
            }
            j = x + 1;
        }
        (out, varargs)
    }

    fn parse_body(&mut self, tidx: u32) {
        let (open, close, kind) = {
            let t = &self.m.types[tidx as usize];
            (t.open as usize, t.close as usize, t.kind)
        };
        let mut i = open + 1;
        if kind == TypeKind::Enum {
            i = self.enum_constants(tidx, i, close);
        }
        while i < close {
            if self.t(i) == ";" {
                i += 1;
                continue;
            }
            let start = i;
            let (j, st) = self.modifiers(i);
            if self.t(j) == "{" {
                let e = self.mt(j);
                self.walk(j + 1, e, tidx);
                i = e + 1;
                continue;
            }
            if let Some(k) = self.type_keyword(j) {
                i = self.parse_type_decl(start, j, k, tidx, false, NONE, st);
                continue;
            }
            let mut k = j;
            let mut tps = Vec::new();
            if self.t(k) == "<" {
                let (p, e) = self.type_params(k);
                tps = p;
                k = e;
            }
            let tname = self.m.types[tidx as usize].name.clone();
            if self.ident(k) && self.t(k) == tname && self.t(k + 1) == "(" {
                i = self.method(start, k, None, tps, tidx, DKind::Ctor, st);
                continue;
            }
            if kind == TypeKind::Record && self.t(k) == tname && self.t(k + 1) == "{" {
                let e = self.mt(k + 1);
                self.walk(k + 2, e, tidx);
                i = e + 1;
                continue;
            }
            if let Some((ty, e)) = self.parse_type(k) {
                if self.ident(e) {
                    i = if self.t(e + 1) == "(" {
                        self.method(start, e, Some(ty), tps, tidx, DKind::Method, st)
                    } else {
                        self.fields(start, e, ty, tidx, st)
                    };
                    continue;
                }
            }
            // Unrecognized: skip to the end of this member.
            let mut x = j.max(i + 1);
            while x < close {
                match self.t(x) {
                    "{" => {
                        x = self.mt(x) + 1;
                        break;
                    }
                    "(" | "[" => x = self.mt(x) + 1,
                    ";" => {
                        x += 1;
                        break;
                    }
                    _ => x += 1,
                }
            }
            i = x;
        }
    }

    fn method(
        &mut self,
        start: usize,
        name_i: usize,
        ty: Option<TypeSyn>,
        tps: Vec<TypeParam>,
        owner: u32,
        kind: DKind,
        st: bool,
    ) -> usize {
        let p = name_i + 1;
        let pe = self.mt(p);
        let mut k = pe + 1;
        let mut ty = ty;
        while self.t(k) == "[" && self.t(k + 1) == "]" {
            if let Some(t) = ty.as_mut() {
                t.dims += 1;
            }
            k += 2;
        }
        if self.t(k) == "throws" {
            let (_, e) = self.type_list(k + 1);
            k = e;
        }
        if self.t(k) == "default" {
            k = self.skip_to_semicolon(k + 1, self.n());
        }
        let head_end = k;
        let (body, next) = if self.t(k) == "{" {
            let e = self.mt(k);
            ((k as u32, e as u32), e + 1)
        } else if self.t(k) == ";" {
            ((NONE, NONE), k + 1)
        } else {
            ((NONE, NONE), k.max(pe + 1))
        };
        let scope_end = if body.1 != NONE { body.1 } else { pe as u32 };
        let (params, varargs) =
            self.params(p, pe, owner, DKind::Param, (p as u32, scope_end), false);
        let mut d = self.new_decl(name_i, kind, start, owner);
        d.ty = ty;
        d.params = params;
        d.varargs = varargs;
        d.is_static = st;
        d.type_params = tps;
        d.head_end = head_end as u32;
        d.body = body;
        self.add_decl(d);
        if body.0 != NONE {
            self.walk(body.0 as usize + 1, body.1 as usize, owner);
        }
        next
    }

    fn fields(&mut self, start: usize, name_i: usize, ty: TypeSyn, owner: u32, st: bool) -> usize {
        let iface = matches!(
            self.m.types[owner as usize].kind,
            TypeKind::Interface | TypeKind::Annotation
        );
        let mut k = name_i;
        loop {
            let mut d = self.new_decl(k, DKind::Field, start, owner);
            let mut t = ty.clone();
            let mut e = k + 1;
            while self.t(e) == "[" && self.t(e + 1) == "]" {
                t.dims += 1;
                e += 2;
            }
            d.ty = Some(t);
            d.is_static = st || iface;
            d.head_end = e as u32;
            let mut init = None;
            if self.t(e) == "=" {
                let b = self.expr_end(e + 1);
                init = Some((e as u32 + 1, b as u32));
                d.init = init;
                e = b;
            }
            self.add_decl(d);
            if let Some((a, b)) = init {
                self.walk(a as usize, b as usize, owner);
            }
            if self.t(e) == ","
                && self.ident(e + 1)
                && matches!(self.t(e + 2), "=" | "," | ";" | "[")
            {
                k = e + 1;
                continue;
            }
            return if self.t(e) == ";" {
                e + 1
            } else {
                e.max(name_i + 1)
            };
        }
    }

    fn enum_constants(&mut self, tidx: u32, mut i: usize, close: usize) -> usize {
        let ename = self.m.types[tidx as usize].name.clone();
        let ename_tok = self.m.types[tidx as usize].name_tok;
        while i < close {
            let (j, _) = self.modifiers(i);
            if !(self.ident(j) && matches!(self.t(j + 1), "," | ";" | "(" | "{" | "}")) {
                return if self.t(j) == ";" { j + 1 } else { j };
            }
            let mut d = self.new_decl(j, DKind::EnumConst, i, tidx);
            d.is_static = true;
            d.ty = Some(TypeSyn {
                segs: vec![(ename.clone(), ename_tok)],
                ..Default::default()
            });
            let mut k = j + 1;
            if self.t(k) == "(" {
                let e = self.mt(k);
                self.walk(k + 1, e, tidx);
                d.head_end = e as u32 + 1;
                k = e + 1;
            }
            self.add_decl(d);
            if self.t(k) == "{" {
                let sup = TypeSyn {
                    segs: vec![(ename.clone(), ename_tok)],
                    ..Default::default()
                };
                k = self.anonymous(j, sup, k, tidx);
            }
            match self.t(k) {
                "," => i = k + 1,
                ";" => return k + 1,
                _ => return k,
            }
        }
        close
    }

    /// An anonymous class body at open; returns the token after it.
    fn anonymous(&mut self, name_tok: usize, sup: TypeSyn, open: usize, owner: u32) -> usize {
        let td = TypeDecl {
            name: String::new(),
            kind: TypeKind::Anonymous,
            name_tok: name_tok as u32,
            start_tok: name_tok as u32,
            open: open as u32,
            close: self.mt(open) as u32,
            outer: owner,
            local: true,
            scope_end: NONE,
            type_params: Vec::new(),
            extends: vec![sup],
            implements: Vec::new(),
            members: Vec::new(),
            nested: Vec::new(),
        };
        let idx = self.m.types.len() as u32;
        self.m.types.push(td);
        self.parse_body(idx);
        self.m.types[idx as usize].close as usize + 1
    }

    fn stmt_start(&self, i: usize) -> bool {
        if i == 0 {
            return false;
        }
        match self.t(i - 1) {
            "{" | "}" | ";" => true,
            ":" => true,
            "(" => i >= 2 && matches!(self.t(i - 2), "for" | "try"),
            _ => false,
        }
    }

    /// A local variable declaration at i; the token after it.
    fn local_decl(&mut self, i: usize, owner: u32) -> Option<usize> {
        let (j, _) = self.modifiers(i);
        let (ty, k) = self.parse_type(j)?;
        if !self.ident(k) || ty.segs.is_empty() || ty.segs.len() == 1 && ty.segs[0].0 == "yield" {
            return None;
        }
        let after = |s: &Self, k: usize| {
            let mut e = k + 1;
            while s.t(e) == "[" && s.t(e + 1) == "]" {
                e += 2;
            }
            matches!(s.t(e), "=" | ";" | "," | ":")
        };
        if !after(self, k) {
            return None;
        }
        let p = self.m.parent[i];
        let end = if p != NONE
            && self.t(p as usize) == "("
            && p > 0
            && self.t(p as usize - 1) == "for"
        {
            self.stmt_body_end(self.mt(p as usize))
        } else if p != NONE && self.t(p as usize) == "(" && p > 0 && self.t(p as usize - 1) == "try"
        {
            let pe = self.mt(p as usize);
            if self.t(pe + 1) == "{" {
                self.mt(pe + 1) as u32
            } else {
                pe as u32
            }
        } else {
            self.block_end(i)
        };
        let is_var = ty.segs.len() == 1 && ty.segs[0].0 == "var";
        let mut k = k;
        loop {
            let mut d = self.new_decl(k, DKind::Local, i, owner);
            let mut t = ty.clone();
            let mut e = k + 1;
            while self.t(e) == "[" && self.t(e + 1) == "]" {
                t.dims += 1;
                e += 2;
            }
            d.is_var = is_var;
            d.ty = (!is_var).then_some(t);
            d.scope = (k as u32, end);
            d.head_end = e as u32;
            let mut init = None;
            if self.t(e) == "=" {
                let b = self.expr_end(e + 1);
                init = Some((e as u32 + 1, b as u32));
                d.init = init;
                e = b;
            }
            self.add_decl(d);
            if let Some((a, b)) = init {
                self.walk(a as usize, b as usize, owner);
            }
            if self.t(e) == "," && self.ident(e + 1) && after(self, e + 1) {
                k = e + 1;
                continue;
            }
            return Some(e);
        }
    }

    fn walk(&mut self, a: usize, b: usize, owner: u32) {
        let mut i = a;
        let b = b.min(self.n());
        while i < b {
            let s = self.t(i);
            if s == "new" {
                let k0 = self.skip_type_annotations(i + 1);
                if let Some((ty, k)) = self.parse_type(k0) {
                    if self.t(k) == "(" {
                        let pe = self.mt(k);
                        self.walk(k + 1, pe, owner);
                        if self.t(pe + 1) == "{" {
                            let tok = ty.segs.last().map(|s| s.1 as usize).unwrap_or(k0);
                            i = self.anonymous(tok, ty, pe + 1, owner);
                        } else {
                            i = pe + 1;
                        }
                        continue;
                    }
                }
                i += 1;
                continue;
            }
            if self.ident(i) && self.t(i + 1) == "->" && !self.is_case_label(i) {
                let mut d = self.new_decl(i, DKind::Param, i, owner);
                d.scope = (i as u32, self.lambda_end(i + 2));
                self.add_decl(d);
                i += 1;
                continue;
            }
            if s == "(" && self.t(self.mt(i) + 1) == "->" {
                let pe = self.mt(i);
                let end = self.lambda_end(pe + 2);
                self.params(i, pe, owner, DKind::Param, (i as u32, end), true);
                i = pe + 1;
                continue;
            }
            if s == "catch" && self.t(i + 1) == "(" {
                let pe = self.mt(i + 1);
                let end = if self.t(pe + 1) == "{" {
                    self.mt(pe + 1) as u32
                } else {
                    pe as u32
                };
                self.params(i + 1, pe, owner, DKind::Local, (i as u32 + 1, end), false);
                i = pe + 1;
                continue;
            }
            if s == "instanceof" || s == "case" {
                let (k, _) = self.modifiers(i + 1);
                if let Some((ty, e)) = self.parse_type(k) {
                    let ok = if s == "case" {
                        matches!(self.t(e + 1), "->" | ":" | "when" | "&&")
                    } else {
                        !matches!(self.t(e + 1), "(" | ".")
                    };
                    if self.ident(e) && ok && self.t(e) != "when" {
                        let mut d = self.new_decl(e, DKind::Local, k, owner);
                        d.ty = Some(ty);
                        d.scope = (e as u32, self.block_end(i));
                        d.head_end = e as u32 + 1;
                        self.add_decl(d);
                        i = e + 1;
                        continue;
                    }
                }
                i += 1;
                continue;
            }
            if self.stmt_start(i)
                && (self.ident(i)
                    || PRIMITIVES.contains(&s)
                    || matches!(
                        s,
                        "final"
                            | "@"
                            | "class"
                            | "interface"
                            | "enum"
                            | "abstract"
                            | "static"
                            | "strictfp"
                    ))
            {
                let (j, st) = self.modifiers(i);
                if let Some(kind) = self.type_keyword(j) {
                    let end = self.block_end(i);
                    i = self.parse_type_decl(i, j, kind, owner, true, end, st);
                    continue;
                }
                if let Some(e) = self.local_decl(i, owner) {
                    i = e.max(i + 1);
                    continue;
                }
            }
            i += 1;
        }
    }

    fn file(&mut self) {
        let n = self.n();
        let (mut i, _) = self.modifiers(0);
        if self.t(i) == "package" {
            let mut k = i + 1;
            let mut name = String::new();
            while k < n && self.t(k) != ";" {
                if self.ident(k) {
                    self.m.package_toks.push(k as u32);
                }
                name.push_str(self.t(k));
                k += 1;
            }
            self.m.package = name;
            i = k + 1;
        } else {
            i = 0;
        }
        while self.t(i) == "import" {
            let mut k = i + 1;
            let is_static = self.t(k) == "static";
            if is_static {
                k += 1;
            }
            let mut imp = Import {
                path: Vec::new(),
                is_static,
                wildcard: false,
            };
            while k < n && self.t(k) != ";" {
                if self.t(k) == "*" {
                    imp.wildcard = true;
                } else if self.ident(k) {
                    imp.path.push((self.t(k).to_string(), k as u32));
                }
                k += 1;
            }
            self.m.imports.push(imp);
            i = k + 1;
        }
        while i < n {
            let start = i;
            let (j, st) = self.modifiers(i);
            if let Some(kind) = self.type_keyword(j) {
                i = self
                    .parse_type_decl(start, j, kind, NONE, false, NONE, st)
                    .max(i + 1);
            } else if self.t(j) == "{" {
                i = self.mt(j) + 1;
            } else {
                i = j + 1;
            }
        }
    }
}

pub fn parse(text: String) -> FileModel {
    let lx = lex::lex(&text);
    let mut m = FileModel {
        line_starts: line_starts(&text),
        text,
        tokens: lx.tokens,
        comments: lx.comments,
        matching: Vec::new(),
        parent: Vec::new(),
        package: String::new(),
        package_toks: Vec::new(),
        imports: Vec::new(),
        types: Vec::new(),
        decls: Vec::new(),
        top: Vec::new(),
        decl_at: HashMap::new(),
        type_at: HashMap::new(),
        locals: HashMap::new(),
    };
    brackets(&mut m);
    Sc { m: &mut m }.file();
    m
}
