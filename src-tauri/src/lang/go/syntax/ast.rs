//! Go syntax tree with byte spans on every node and identifier.
//!
//! Expressions (types are expressions, as in go/ast) and statements live in
//! per-file arenas and are referenced by ExprId and StmtId, so later passes
//! can keep dense side tables (types, resolved objects) indexed by id.
//! Declarations, specs and fields are owned inline. Comment groups live in
//! File::comments; doc and line comments point into it by CommentId.

use super::pos::Span;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ExprId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct StmtId(pub u32);

/// Index into File::comments.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct CommentId(pub u32);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ident {
    pub name: String,
    pub span: Span,
}

impl Ident {
    pub fn is_blank(&self) -> bool {
        self.name == "_"
    }
    pub fn is_exported(&self) -> bool {
        self.name.chars().next().is_some_and(char::is_uppercase)
    }
}

/// One // or /* */ comment; text keeps the markers.
#[derive(Clone, Debug)]
pub struct Comment {
    pub span: Span,
    pub text: String,
}

/// Adjacent comments with no token and at most one line break between them.
#[derive(Clone, Debug)]
pub struct CommentGroup {
    pub list: Vec<Comment>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LitKind {
    Int,
    Float,
    Imag,
    Char,
    String,
}

/// Literal as written (quotes and prefixes kept); see unquote for strings.
#[derive(Clone, Debug)]
pub struct BasicLit {
    pub kind: LitKind,
    pub raw: String,
    pub span: Span,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnaryOp {
    Pos,   // +x
    Neg,   // -x
    Not,   // !x
    Xor,   // ^x
    Addr,  // &x
    Recv,  // <-x
    Tilde, // ~T in constraints
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BinaryOp {
    Add,
    Sub,
    Mul,
    Quo,
    Rem,
    And,
    Or,
    Xor,
    Shl,
    Shr,
    AndNot,
    LAnd,
    LOr,
    Eql,
    Neq,
    Lss,
    Leq,
    Gtr,
    Geq,
}

impl BinaryOp {
    /// Go operator precedence (5 binds tightest).
    pub fn precedence(self) -> u8 {
        use BinaryOp::*;
        match self {
            LOr => 1,
            LAnd => 2,
            Eql | Neq | Lss | Leq | Gtr | Geq => 3,
            Add | Sub | Or | Xor => 4,
            Mul | Quo | Rem | Shl | Shr | And | AndNot => 5,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssignOp {
    /// =
    Assign,
    /// :=
    Define,
    /// += -= ... &^=
    Op(BinaryOp),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChanDir {
    Both,
    Send, // chan<- T
    Recv, // <-chan T
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BranchKind {
    Break,
    Continue,
    Goto,
    Fallthrough,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenKind {
    Import,
    Const,
    Type,
    Var,
}

#[derive(Clone, Debug)]
pub struct Expr {
    pub span: Span,
    pub kind: ExprKind,
}

#[derive(Clone, Debug)]
pub enum ExprKind {
    /// Missing or unparsable expression; span marks where it was expected.
    Bad,
    Ident(Ident),
    BasicLit(BasicLit),
    /// T{...}; ty is None for elided types inside outer literals. Elements
    /// may be KeyValue.
    CompositeLit {
        ty: Option<ExprId>,
        lbrace: u32,
        elts: Vec<ExprId>,
    },
    FuncLit {
        ty: Box<FuncType>,
        body: Block,
    },
    Paren(ExprId),
    Selector {
        x: ExprId,
        sel: Ident,
    },
    /// x[i] and generic instantiation x[T1, T2].
    Index {
        x: ExprId,
        indices: Vec<ExprId>,
    },
    Slice {
        x: ExprId,
        low: Option<ExprId>,
        high: Option<ExprId>,
        max: Option<ExprId>,
        three: bool,
    },
    /// x.(T); ty is None for x.(type) in type switches.
    TypeAssert {
        x: ExprId,
        ty: Option<ExprId>,
    },
    Call {
        fun: ExprId,
        args: Vec<ExprId>,
        /// Offset of a trailing ... (f(xs...)).
        ellipsis: Option<u32>,
    },
    /// *x: pointer type or dereference.
    Star(ExprId),
    Unary {
        op: UnaryOp,
        x: ExprId,
    },
    Binary {
        op: BinaryOp,
        op_pos: u32,
        x: ExprId,
        y: ExprId,
    },
    KeyValue {
        key: ExprId,
        value: ExprId,
    },
    /// ...T in a variadic parameter, or the [...] length of an array type
    /// (elem None).
    Ellipsis(Option<ExprId>),
    /// [len]elem; len None for slices.
    ArrayType {
        len: Option<ExprId>,
        elem: ExprId,
    },
    StructType(FieldList),
    FuncType(Box<FuncType>),
    /// Methods have one name and a FuncType; embedded interfaces and type
    /// terms (~int | string) have no names.
    InterfaceType(FieldList),
    MapType {
        key: ExprId,
        value: ExprId,
    },
    ChanType {
        dir: ChanDir,
        value: ExprId,
    },
}

#[derive(Clone, Debug)]
pub struct FuncType {
    /// From the func keyword (or the parameter list for method specs in
    /// interfaces) to the end of the results.
    pub span: Span,
    pub type_params: Option<FieldList>,
    pub params: FieldList,
    pub results: Option<FieldList>,
}

/// One parameter group, struct field group, embedded field, interface
/// element or type parameter group. names is empty for anonymous params,
/// embedded fields and interface embeds/terms.
#[derive(Clone, Debug)]
pub struct Field {
    pub doc: Option<CommentId>,
    pub names: Vec<Ident>,
    pub ty: ExprId,
    pub tag: Option<BasicLit>,
    pub comment: Option<CommentId>,
    pub span: Span,
}

/// Fields between ( ) [ ] or { }; span includes the delimiters when present.
/// A single unparenthesized result type is a FieldList without delimiters.
#[derive(Clone, Debug, Default)]
pub struct FieldList {
    pub span: Span,
    pub list: Vec<Field>,
}

impl FieldList {
    /// Number of declared entries (a group a, b int counts 2).
    pub fn num_fields(&self) -> usize {
        self.list.iter().map(|f| f.names.len().max(1)).sum()
    }
}

/// { stmts }; span covers both braces (or up to where recovery stopped).
#[derive(Clone, Debug, Default)]
pub struct Block {
    pub span: Span,
    pub stmts: Vec<StmtId>,
}

#[derive(Clone, Debug)]
pub struct Stmt {
    pub span: Span,
    pub kind: StmtKind,
}

/// case x, y: body / default: body. In type switches list holds types.
/// span runs from the case keyword to the end of the last body statement.
#[derive(Clone, Debug)]
pub struct CaseClause {
    pub span: Span,
    pub default: bool,
    pub list: Vec<ExprId>,
    pub colon: u32,
    pub body: Vec<StmtId>,
}

/// case send-or-receive: body / default: body inside select.
#[derive(Clone, Debug)]
pub struct CommClause {
    pub span: Span,
    /// None for default.
    pub comm: Option<StmtId>,
    pub colon: u32,
    pub body: Vec<StmtId>,
}

#[derive(Clone, Debug)]
pub enum StmtKind {
    Bad,
    /// Local const, type or var declaration.
    Decl(GenDecl),
    /// Explicit ; or the empty statement after a label.
    Empty,
    Labeled {
        label: Ident,
        stmt: StmtId,
    },
    Expr(ExprId),
    Send {
        chan: ExprId,
        value: ExprId,
    },
    IncDec {
        x: ExprId,
        inc: bool,
    },
    Assign {
        lhs: Vec<ExprId>,
        op: AssignOp,
        op_pos: u32,
        rhs: Vec<ExprId>,
    },
    Go(ExprId),
    Defer(ExprId),
    Return(Vec<ExprId>),
    Branch {
        kind: BranchKind,
        label: Option<Ident>,
    },
    Block(Block),
    If {
        init: Option<StmtId>,
        cond: ExprId,
        then: Block,
        /// Either an If statement or a Block statement.
        els: Option<StmtId>,
    },
    Switch {
        init: Option<StmtId>,
        tag: Option<ExprId>,
        /// Span of { ... }.
        body: Span,
        clauses: Vec<CaseClause>,
    },
    /// switch [init;] [bind :=] x.(type) { ... }
    TypeSwitch {
        init: Option<StmtId>,
        /// The symbol declared by bind := x.(type), implicitly redeclared
        /// with the clause type in each clause.
        bind: Option<Ident>,
        /// The asserted operand x.
        x: ExprId,
        body: Span,
        clauses: Vec<CaseClause>,
    },
    Select {
        body: Span,
        clauses: Vec<CommClause>,
    },
    For {
        init: Option<StmtId>,
        cond: Option<ExprId>,
        post: Option<StmtId>,
        body: Block,
    },
    /// for [key [, value] (:= | =)] range x { ... }
    Range {
        key: Option<ExprId>,
        value: Option<ExprId>,
        /// Define or Assign; None for "for range x".
        tok: Option<AssignOp>,
        x: ExprId,
        body: Block,
    },
}

#[derive(Clone, Debug)]
pub struct ImportSpec {
    pub doc: Option<CommentId>,
    /// Alias, "." or "_".
    pub name: Option<Ident>,
    pub path: BasicLit,
    pub comment: Option<CommentId>,
    pub span: Span,
}

impl ImportSpec {
    /// The unquoted import path ("" when the literal is broken).
    pub fn path_value(&self) -> String {
        super::unquote(&self.path.raw).unwrap_or_default()
    }
}

#[derive(Clone, Debug)]
pub struct ValueSpec {
    pub doc: Option<CommentId>,
    pub names: Vec<Ident>,
    pub ty: Option<ExprId>,
    /// Empty for const specs that repeat the previous expression list.
    pub values: Vec<ExprId>,
    /// Position of this spec inside its const group (the value of iota).
    pub iota: u32,
    pub comment: Option<CommentId>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct TypeSpec {
    pub doc: Option<CommentId>,
    pub name: Ident,
    pub type_params: Option<FieldList>,
    /// type A = B
    pub alias: bool,
    pub ty: ExprId,
    pub comment: Option<CommentId>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum Spec {
    Import(ImportSpec),
    Value(ValueSpec),
    Type(TypeSpec),
}

impl Spec {
    pub fn span(&self) -> Span {
        match self {
            Spec::Import(s) => s.span,
            Spec::Value(s) => s.span,
            Spec::Type(s) => s.span,
        }
    }
}

#[derive(Clone, Debug)]
pub struct GenDecl {
    /// Doc of the whole declaration (specs in a group carry their own).
    pub doc: Option<CommentId>,
    pub kind: GenKind,
    /// Span of the keyword.
    pub kw: Span,
    /// Parenthesized group.
    pub grouped: bool,
    pub specs: Vec<Spec>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct FuncDecl {
    pub doc: Option<CommentId>,
    /// Receiver list for methods.
    pub recv: Option<FieldList>,
    pub name: Ident,
    pub ty: FuncType,
    /// None for declarations without body (assembly stubs); Some(empty)
    /// with File::bodies_skipped when parsed with skip_bodies.
    pub body: Option<Block>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum Decl {
    Gen(GenDecl),
    Func(FuncDecl),
    /// Tokens skipped during recovery.
    Bad(Span),
}

impl Decl {
    pub fn span(&self) -> Span {
        match self {
            Decl::Gen(d) => d.span,
            Decl::Func(d) => d.span,
            Decl::Bad(s) => *s,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxError {
    pub span: Span,
    pub message: String,
}

/// One parsed source file. Never fails: broken input yields Bad nodes,
/// missing pieces and entries in errors.
#[derive(Clone, Debug, Default)]
pub struct File {
    /// Span of the package keyword, None when the clause is missing.
    pub package: Option<Span>,
    pub name: Option<Ident>,
    /// Doc comment of the package clause.
    pub doc: Option<CommentId>,
    pub decls: Vec<Decl>,
    /// All comment groups in source order.
    pub comments: Vec<CommentGroup>,
    pub exprs: Vec<Expr>,
    pub stmts: Vec<Stmt>,
    pub errors: Vec<SyntaxError>,
    /// Expression of the //go:build line before the package clause.
    pub go_build: Option<String>,
    /// Old style // +build lines (text after "+build").
    pub plus_build: Vec<String>,
    /// Function bodies were not parsed (ParseOptions::skip_bodies).
    pub bodies_skipped: bool,
    /// Source length in bytes.
    pub len: u32,
}

impl File {
    pub fn expr(&self, id: ExprId) -> &Expr {
        &self.exprs[id.0 as usize]
    }

    pub fn stmt(&self, id: StmtId) -> &Stmt {
        &self.stmts[id.0 as usize]
    }

    pub fn comment(&self, id: CommentId) -> &CommentGroup {
        &self.comments[id.0 as usize]
    }

    /// Cleaned text of a doc or line comment (see CommentGroup::text).
    pub fn doc_text(&self, id: Option<CommentId>) -> String {
        id.map(|id| self.comment(id).text()).unwrap_or_default()
    }

    pub fn package_name(&self) -> Option<&str> {
        self.name.as_ref().map(|n| n.name.as_str())
    }

    /// Import specs of all import declarations, in source order.
    pub fn imports(&self) -> impl Iterator<Item = &ImportSpec> {
        self.decls
            .iter()
            .flat_map(|d| match d {
                Decl::Gen(g) if g.kind == GenKind::Import => g.specs.as_slice(),
                _ => &[],
            })
            .filter_map(|s| match s {
                Spec::Import(i) => Some(i),
                _ => None,
            })
    }

    /// Identifier text of an Ident expression.
    pub fn ident_of(&self, id: ExprId) -> Option<&Ident> {
        match &self.expr(id).kind {
            ExprKind::Ident(i) => Some(i),
            _ => None,
        }
    }

    /// Strips parentheses: ((x)) -> x.
    pub fn unparen(&self, mut id: ExprId) -> ExprId {
        while let ExprKind::Paren(inner) = self.expr(id).kind {
            id = inner;
        }
        id
    }
}

impl std::ops::Index<ExprId> for File {
    type Output = Expr;
    fn index(&self, id: ExprId) -> &Expr {
        self.expr(id)
    }
}

impl std::ops::Index<StmtId> for File {
    type Output = Stmt;
    fn index(&self, id: StmtId) -> &Stmt {
        self.stmt(id)
    }
}

impl CommentGroup {
    pub fn span(&self) -> Span {
        match (self.list.first(), self.list.last()) {
            (Some(a), Some(b)) => a.span.to(b.span),
            _ => Span::default(),
        }
    }

    /// Comment text without markers, like go/ast CommentGroup.Text: drops
    /// // and /* */, directive lines (//go:..., //line, //export ...),
    /// leading blank lines and trailing spaces, collapses runs of blank
    /// lines and ends with one newline when non-empty.
    pub fn text(&self) -> String {
        let mut lines: Vec<String> = Vec::new();
        for c in &self.list {
            let t = c.text.as_str();
            if let Some(body) = t.strip_prefix("//") {
                if is_directive(body) {
                    continue;
                }
                let body = body.strip_prefix(' ').unwrap_or(body);
                lines.push(body.to_string());
            } else {
                let body = t.strip_prefix("/*").unwrap_or(t);
                let body = body.strip_suffix("*/").unwrap_or(body);
                lines.extend(body.split('\n').map(str::to_string));
            }
        }
        let mut out: Vec<String> = Vec::new();
        for line in lines {
            let line = line.trim_end().to_string();
            if line.is_empty() && out.last().map_or(true, |l| l.is_empty()) {
                continue;
            }
            out.push(line);
        }
        while out.last().is_some_and(|l| l.is_empty()) {
            out.pop();
        }
        if out.is_empty() {
            return String::new();
        }
        let mut text = out.join("\n");
        text.push('\n');
        text
    }
}

fn is_directive(body: &str) -> bool {
    if body.starts_with("line ") || body.starts_with("extern ") || body.starts_with("export ") {
        return true;
    }
    // //[a-z0-9]+:[a-z0-9] such as //go:build or //nolint:x
    let colon = match body.find(':') {
        Some(i) if i > 0 => i,
        _ => return false,
    };
    body[..colon]
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && body[colon + 1..]
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}
